import { AppError, CircuitBreaker, envInt, retry, type Logger } from '@scale/common';

export type ReserveOutcome =
  | { kind: 'reserved'; amountCents: number }
  | { kind: 'sold_out' }
  | { kind: 'not_found' }
  | { kind: 'already_cancelled' };

class UpstreamError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

/**
 * Synchronous call orders -> catalog. Every network call needs:
 *  - a TIMEOUT (a slow dependency must not hold our request forever)
 *  - RETRIES with backoff+jitter, only because reserve is idempotent (keyed by orderId)
 *  - a CIRCUIT BREAKER (if catalog is down, fail fast instead of piling up waiting requests)
 * Business answers (409 sold out, 404) are NOT failures for the breaker.
 */
export class CatalogClient {
  private readonly breaker = new CircuitBreaker({
    name: 'catalog',
    failureThreshold: envInt('CATALOG_CB_FAILURES', 5),
    openDurationMs: envInt('CATALOG_CB_OPEN_MS', 5000),
  });
  private readonly timeoutMs = envInt('CATALOG_TIMEOUT_MS', 1500);

  constructor(private readonly baseUrl: string, private readonly log: Logger) {}

  async reserve(args: { orderId: string; eventId: string; quantity: number; requestId: string }): Promise<ReserveOutcome> {
    return this.breaker.exec(() =>
      retry(() => this.reserveOnce(args), {
        retries: envInt('CATALOG_RETRIES', 2),
        baseDelayMs: 50,
        maxDelayMs: 500,
        isRetryable: (err) => !(err instanceof UpstreamError && err.status !== undefined && err.status < 500),
        onRetry: (err, attempt, delay) => this.log.warn({ err: (err as Error).message, attempt, delay }, 'retrying catalog reserve'),
      }),
    );
  }

  private async reserveOnce(args: { orderId: string; eventId: string; quantity: number; requestId: string }): Promise<ReserveOutcome> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/internal/reservations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': args.requestId },
        body: JSON.stringify({ orderId: args.orderId, eventId: args.eventId, quantity: args.quantity }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new UpstreamError(`catalog unreachable: ${(err as Error).message}`);
    }
    if (res.status === 200 || res.status === 201) {
      const body = (await res.json()) as { amountCents: number };
      return { kind: 'reserved', amountCents: body.amountCents };
    }
    if (res.status === 404) return { kind: 'not_found' };
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      return body.error?.code === 'reservation_released' ? { kind: 'already_cancelled' } : { kind: 'sold_out' };
    }
    await res.body?.cancel();
    throw new UpstreamError(`catalog returned ${res.status}`, res.status);
  }
}

export const isUpstreamFailure = (err: unknown) => !(err instanceof AppError);

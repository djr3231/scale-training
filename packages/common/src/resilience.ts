import { gauge, counter } from './metrics';
import { sleep } from './time';

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Return false to stop retrying (e.g. a 4xx is not worth retrying). */
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/**
 * Retry with exponential backoff and "full jitter" (AWS architecture blog).
 * Jitter matters at scale: without it, many clients that failed together retry together
 * and hit the recovering service with a synchronized wave (thundering herd).
 * ONLY retry operations that are idempotent.
 */
export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= opts.retries || (opts.isRetryable && !opts.isRetryable(err))) throw err;
      const cap = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
      const delay = Math.round(Math.random() * cap);
      opts.onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
      attempt++;
    }
  }
}

export class CircuitOpenError extends Error {
  constructor(name: string) {
    super(`Circuit "${name}" is open`);
    this.name = 'CircuitOpenError';
  }
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  name: string;
  /** Open the circuit after this many failures in a row. */
  failureThreshold: number;
  /** How long to stay open before letting one trial request through. */
  openDurationMs: number;
  /** Errors for which this returns false do not count as failures (e.g. "sold out" is a valid answer). */
  isFailure?: (err: unknown) => boolean;
  now?: () => number;
}

const STATE_VALUE: Record<CircuitState, number> = { closed: 0, half_open: 1, open: 2 };

/**
 * A minimal circuit breaker.
 *  closed    -> calls go through; count consecutive failures.
 *  open      -> fail fast without calling the dependency (gives it time to recover,
 *               and keeps OUR threads/sockets/latency budget free).
 *  half_open -> let one trial call through; success closes, failure opens again.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly now: () => number;
  private readonly stateGauge = gauge('circuit_breaker_state', 'Circuit state: 0=closed 1=half_open 2=open', ['circuit']);
  private readonly rejected = counter('circuit_breaker_rejected_total', 'Calls rejected because the circuit is open', ['circuit']);

  constructor(private readonly opts: CircuitBreakerOptions) {
    this.now = opts.now ?? Date.now;
    this.stateGauge.set({ circuit: opts.name }, 0);
  }

  get currentState(): CircuitState {
    if (this.state === 'open' && this.now() - this.openedAt >= this.opts.openDurationMs) {
      this.transition('half_open');
    }
    return this.state;
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.currentState;
    if (state === 'open' || (state === 'half_open' && this.trialInFlight)) {
      this.rejected.inc({ circuit: this.opts.name });
      throw new CircuitOpenError(this.opts.name);
    }
    const isTrial = state === 'half_open';
    if (isTrial) this.trialInFlight = true;
    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      if (this.opts.isFailure && !this.opts.isFailure(err)) this.onSuccess();
      else this.onFailure();
      throw err;
    } finally {
      if (isTrial) this.trialInFlight = false;
    }
  }

  private onSuccess() {
    this.failures = 0;
    if (this.state !== 'closed') this.transition('closed');
  }

  private onFailure() {
    this.failures++;
    if (this.state === 'half_open' || this.failures >= this.opts.failureThreshold) {
      this.openedAt = this.now();
      this.transition('open');
    }
  }

  private transition(to: CircuitState) {
    this.state = to;
    this.stateGauge.set({ circuit: this.opts.name }, STATE_VALUE[to]);
  }
}

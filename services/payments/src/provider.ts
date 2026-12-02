import { envFloat, envInt, sleep } from '@scale/common';

export class TransientProviderError extends Error {}

export type ChargeResult = { ok: true } | { ok: false; reason: string };

/**
 * Fake external payment provider (think Stripe/Adyen). Tunable to practice failure handling:
 *   PAYMENT_LATENCY_MS            base latency of a charge
 *   PAYMENT_DECLINE_RATE          card declined (a business failure -> order cancelled)
 *   PAYMENT_TRANSIENT_ERROR_RATE  network error / 5xx (retried by the consumer)
 * A real provider receives an idempotency key (we send orderId) so a retried charge is not taken twice.
 */
export class FakePaymentProvider {
  private readonly latency = envInt('PAYMENT_LATENCY_MS', 100);
  private readonly declineRate = envFloat('PAYMENT_DECLINE_RATE', 0.1);
  private readonly transientRate = envFloat('PAYMENT_TRANSIENT_ERROR_RATE', 0.02);

  async charge(_idempotencyKey: string, _amountCents: number): Promise<ChargeResult> {
    await sleep(this.latency * (0.5 + Math.random()));
    if (Math.random() < this.transientRate) throw new TransientProviderError('provider timeout');
    if (Math.random() < this.declineRate) return { ok: false, reason: 'card_declined' };
    return { ok: true };
  }
}

import {
  counter,
  enqueueEvent,
  EventTypes,
  Topics,
  uuidv7,
  type Db,
  type EventEnvelope,
  type Logger,
  type OrderCreated,
  type PaymentFailed,
  type PaymentSucceeded,
} from '@scale/common';
import type { FakePaymentProvider } from './provider';

const SOURCE = 'payments';

interface PaymentRow {
  id: string;
  order_id: string;
  amount_cents: number;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
}

export class PaymentService {
  private readonly outcomes = counter('payments_total', 'Payment outcomes', ['result']);

  constructor(
    private readonly db: Db,
    private readonly provider: FakePaymentProvider,
    private readonly log: Logger,
  ) {}

  /**
   * Idempotency here uses a NATURAL KEY (order_id UNIQUE) instead of the processed_messages table.
   * IMPORTANT: the slow external call is OUTSIDE any DB transaction. Holding a transaction (and a
   * pooled connection) open while waiting on the network is a classic way to exhaust the pool.
   */
  async handleOrderCreated(event: EventEnvelope<OrderCreated>): Promise<void> {
    const { orderId, userId, amountCents } = event.data;

    // 1. Get or create the payment row.
    const inserted = await this.db.write.query<PaymentRow>(
      `INSERT INTO payments (id, order_id, user_id, amount_cents, status) VALUES ($1, $2, $3, $4, 'PENDING')
       ON CONFLICT (order_id) DO NOTHING RETURNING id, order_id, amount_cents, status`,
      [uuidv7(), orderId, userId, amountCents],
    );
    const payment =
      inserted.rows[0] ??
      (await this.db.write.query<PaymentRow>('SELECT id, order_id, amount_cents, status FROM payments WHERE order_id = $1', [orderId])).rows[0]!;
    if (payment.status !== 'PENDING') {
      this.outcomes.inc({ result: 'duplicate' });
      return; // already handled (duplicate delivery)
    }

    // 2. Call the provider (no transaction open). Transient errors throw -> the consumer retries.
    await this.db.write.query('UPDATE payments SET attempts = attempts + 1 WHERE id = $1', [payment.id]);
    const result = await this.provider.charge(orderId, amountCents);

    // 3. Record the result + event atomically. `WHERE status = 'PENDING'` guards against a
    //    concurrent duplicate that finished first.
    await this.db.tx(async (c) => {
      const upd = await c.query(
        `UPDATE payments SET status = $2, failure_reason = $3, updated_at = now() WHERE id = $1 AND status = 'PENDING'`,
        [payment.id, result.ok ? 'SUCCEEDED' : 'FAILED', result.ok ? null : result.reason],
      );
      if (upd.rowCount === 0) return;
      if (result.ok) {
        await enqueueEvent<PaymentSucceeded>(c, {
          topic: Topics.payments, key: orderId, type: EventTypes.PaymentSucceeded, source: SOURCE,
          data: { paymentId: payment.id, orderId, amountCents },
        });
      } else {
        await enqueueEvent<PaymentFailed>(c, {
          topic: Topics.payments, key: orderId, type: EventTypes.PaymentFailed, source: SOURCE,
          data: { paymentId: payment.id, orderId, reason: result.reason },
        });
      }
    });
    this.outcomes.inc({ result: result.ok ? 'succeeded' : 'failed' });
    this.log.debug({ orderId, ok: result.ok }, 'payment processed');
  }

  async getByOrder(orderId: string) {
    const { rows } = await this.db.read.query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
    return rows[0] ?? null;
  }
}

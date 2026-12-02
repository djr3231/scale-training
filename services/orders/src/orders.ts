import { createHash } from 'node:crypto';
import type pg from 'pg';
import {
  conflict,
  counter,
  enqueueEvent,
  EventTypes,
  notFound,
  processOnce,
  serviceUnavailable,
  Topics,
  unprocessable,
  uuidv7,
  type Db,
  type EventEnvelope,
  type Logger,
  type OrderCancelled,
  type OrderCancelReason,
  type OrderConfirmed,
  type OrderCreated,
  type PaymentFailed,
  type PaymentSucceeded,
} from '@scale/common';
import type { CatalogClient } from './catalog-client';
import type { OrderStatus } from './order-state';

const SOURCE = 'orders';

export interface OrderRow {
  id: string;
  user_id: string;
  event_id: string;
  quantity: number;
  amount_cents: number | null;
  status: OrderStatus;
  status_reason: string | null;
  idempotency_key: string | null;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
}

export interface OrderDto {
  id: string;
  userId: string;
  eventId: string;
  quantity: number;
  amountCents: number | null;
  status: OrderStatus;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export const toDto = (r: OrderRow): OrderDto => ({
  id: r.id,
  userId: r.user_id,
  eventId: r.event_id,
  quantity: r.quantity,
  amountCents: r.amount_cents,
  status: r.status,
  statusReason: r.status_reason,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

export interface CreateOrderResult {
  order: OrderDto;
  replay: boolean;
}

export class OrderService {
  private readonly created = counter('orders_create_total', 'Order creation outcomes', ['result']);
  private readonly transitions = counter('orders_transitions_total', 'Order status transitions', ['to', 'reason']);
  private readonly paymentAfterCancel = counter(
    'orders_payment_after_cancel_total',
    'Payments that succeeded for orders that were already cancelled (need a refund!)',
  );

  constructor(
    private readonly db: Db,
    private readonly catalog: CatalogClient,
    private readonly log: Logger,
  ) {}

  /**
   * Create an order. Steps (each one safe to crash after):
   *  1. INSERT order PENDING (unique user+Idempotency-Key -> duplicates are detected by the DB)
   *  2. reserve tickets in catalog (sync call, idempotent by orderId)
   *  3. in ONE transaction: mark RESERVED + write order.created to the outbox
   *  -> payments picks it up asynchronously. The client polls GET /orders/:id.
   * If we crash between 1 and 3, the reaper cancels the PENDING order and releases tickets.
   */
  async create(userId: string, idempotencyKey: string, eventId: string, quantity: number, requestId: string): Promise<CreateOrderResult> {
    const requestHash = createHash('sha256').update(JSON.stringify({ eventId, quantity })).digest('hex');
    const id = uuidv7();
    const inserted = await this.db.write.query<OrderRow>(
      `INSERT INTO orders (id, user_id, event_id, quantity, status, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, 'PENDING', $5, $6)
       ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [id, userId, eventId, quantity, idempotencyKey, requestHash],
    );

    if (inserted.rowCount === 0) return this.replay(userId, idempotencyKey, requestHash);

    let outcome;
    try {
      outcome = await this.catalog.reserve({ orderId: id, eventId, quantity, requestId });
    } catch (err) {
      // We don't know if catalog reserved or not (timeout after success?). Cancel the order and
      // publish order.cancelled: catalog releases the tickets if it did reserve them.
      this.log.warn({ err: (err as Error).message, orderId: id }, 'reservation failed, compensating');
      await this.cancel(id, ['PENDING'], 'catalog_unavailable', { releaseIdempotencyKey: true });
      this.created.inc({ result: 'catalog_unavailable' });
      throw serviceUnavailable('catalog_unavailable', 'Could not reserve tickets right now. Retry with the same Idempotency-Key.');
    }

    switch (outcome.kind) {
      case 'reserved': {
        const order = await this.db.tx(async (c) => {
          const { rows } = await c.query<OrderRow>(
            `UPDATE orders SET status = 'RESERVED', amount_cents = $2, updated_at = now()
              WHERE id = $1 AND status = 'PENDING' RETURNING *`,
            [id, outcome.amountCents],
          );
          const row = rows[0];
          if (!row) return null; // the reaper cancelled it meanwhile (very slow request)
          await enqueueEvent<OrderCreated>(c, {
            topic: Topics.orders,
            key: id,
            type: EventTypes.OrderCreated,
            source: SOURCE,
            data: { orderId: id, userId, eventId, quantity, amountCents: outcome.amountCents },
          });
          return row;
        });
        this.transitions.inc({ to: 'RESERVED', reason: 'reserved' });
        this.created.inc({ result: 'reserved' });
        return { order: toDto(order ?? (await this.getRow(id))!), replay: false };
      }
      case 'sold_out': {
        await this.reject(id, 'sold_out');
        this.created.inc({ result: 'sold_out' });
        throw conflict('sold_out', 'Not enough tickets left', { orderId: id });
      }
      case 'not_found': {
        await this.reject(id, 'event_not_found');
        this.created.inc({ result: 'event_not_found' });
        throw notFound('Event not found');
      }
      case 'already_cancelled': {
        this.created.inc({ result: 'already_cancelled' });
        return { order: toDto((await this.getRow(id))!), replay: false };
      }
    }
  }

  private async replay(userId: string, idempotencyKey: string, requestHash: string): Promise<CreateOrderResult> {
    const { rows } = await this.db.write.query<OrderRow>(
      'SELECT * FROM orders WHERE user_id = $1 AND idempotency_key = $2',
      [userId, idempotencyKey],
    );
    const existing = rows[0];
    if (!existing) throw conflict('idempotency_conflict', 'Concurrent request with the same Idempotency-Key, retry');
    if (existing.request_hash !== requestHash) {
      throw unprocessable('idempotency_key_reused', 'Idempotency-Key was already used with a different request body');
    }
    if (existing.status === 'PENDING') {
      throw conflict('request_in_progress', 'A request with this Idempotency-Key is still in progress');
    }
    if (existing.status === 'REJECTED') {
      throw conflict(existing.status_reason ?? 'rejected', 'Order was rejected', { orderId: existing.id });
    }
    this.created.inc({ result: 'replay' });
    return { order: toDto(existing), replay: true };
  }

  private async reject(id: string, reason: string) {
    await this.db.write.query(
      `UPDATE orders SET status = 'REJECTED', status_reason = $2, updated_at = now() WHERE id = $1 AND status = 'PENDING'`,
      [id, reason],
    );
    this.transitions.inc({ to: 'REJECTED', reason });
  }

  /** Cancel + compensation event, in one transaction (outbox). */
  async cancel(
    id: string,
    from: OrderStatus[],
    reason: OrderCancelReason,
    opts: { releaseIdempotencyKey?: boolean; client?: pg.PoolClient } = {},
  ): Promise<boolean> {
    const run = async (c: pg.PoolClient) => {
      const { rows } = await c.query<OrderRow>(
        `UPDATE orders SET status = 'CANCELLED', status_reason = $3, updated_at = now(),
                idempotency_key = CASE WHEN $4 THEN NULL ELSE idempotency_key END
          WHERE id = $1 AND status = ANY($2::text[]) RETURNING *`,
        [id, from, reason, opts.releaseIdempotencyKey ?? false],
      );
      const row = rows[0];
      if (!row) return false;
      await enqueueEvent<OrderCancelled>(c, {
        topic: Topics.orders,
        key: id,
        type: EventTypes.OrderCancelled,
        source: SOURCE,
        data: { orderId: id, userId: row.user_id, eventId: row.event_id, quantity: row.quantity, reason },
      });
      this.transitions.inc({ to: 'CANCELLED', reason });
      return true;
    };
    return opts.client ? run(opts.client) : this.db.tx(run);
  }

  async getRow(id: string): Promise<OrderRow | undefined> {
    // Read from the PRIMARY: right after POST /orders the client polls this, and a replica
    // could still be behind ("read your own writes").
    const { rows } = await this.db.write.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
    return rows[0];
  }

  async listForUser(userId: string, limit: number, cursor?: string): Promise<{ items: OrderDto[]; nextCursor: string | null }> {
    const { rows } = cursor
      ? await this.db.read.query<OrderRow>(
          'SELECT * FROM orders WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
          [userId, cursor, limit],
        )
      : await this.db.read.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT $2', [userId, limit]);
    return { items: rows.map(toDto), nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
  }

  // ---- Saga: reactions to payment events --------------------------------------------------

  async onPaymentSucceeded(event: EventEnvelope<PaymentSucceeded>, consumer: string): Promise<void> {
    await processOnce(this.db, consumer, event.id, async (c) => {
      const { rows } = await c.query<OrderRow>(
        `UPDATE orders SET status = 'CONFIRMED', updated_at = now() WHERE id = $1 AND status = 'RESERVED' RETURNING *`,
        [event.data.orderId],
      );
      const row = rows[0];
      if (!row) {
        const current = await c.query<OrderRow>('SELECT status FROM orders WHERE id = $1', [event.data.orderId]);
        if (current.rows[0]?.status === 'CANCELLED') {
          // Money was taken for a cancelled order. Real systems trigger a refund here.
          this.paymentAfterCancel.inc();
          this.log.error({ orderId: event.data.orderId }, 'payment succeeded for cancelled order - refund required');
        }
        return;
      }
      await enqueueEvent<OrderConfirmed>(c, {
        topic: Topics.orders,
        key: row.id,
        type: EventTypes.OrderConfirmed,
        source: SOURCE,
        data: { orderId: row.id, userId: row.user_id, eventId: row.event_id, quantity: row.quantity, amountCents: row.amount_cents ?? 0 },
      });
      this.transitions.inc({ to: 'CONFIRMED', reason: 'payment_succeeded' });
    });
  }

  async onPaymentFailed(event: EventEnvelope<PaymentFailed>, consumer: string): Promise<void> {
    await processOnce(this.db, consumer, event.id, async (c) => {
      await this.cancel(event.data.orderId, ['RESERVED'], 'payment_failed', { client: c });
    });
  }

  // ---- Reaper ----------------------------------------------------------------------------

  /**
   * Finds orders stuck in a non-final state and cancels them. Runs on EVERY replica:
   * FOR UPDATE SKIP LOCKED lets replicas split the work without leader election
   * (a row locked by replica A is simply skipped by replica B).
   */
  async reapStuck(status: 'PENDING' | 'RESERVED', olderThanSec: number, reason: OrderCancelReason): Promise<number> {
    return this.db.tx(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id FROM orders
          WHERE status = $1 AND updated_at < now() - make_interval(secs => $2)
          ORDER BY updated_at LIMIT 100
          FOR UPDATE SKIP LOCKED`,
        [status, olderThanSec],
      );
      for (const r of rows) await this.cancel(r.id, [status], reason, { client: c });
      if (rows.length) this.log.warn({ count: rows.length, status, reason }, 'reaper cancelled stuck orders');
      return rows.length;
    });
  }
}

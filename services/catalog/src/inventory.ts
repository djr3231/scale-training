import type pg from 'pg';
import { counter, histogram, pgErrorCode, PgErrors, type Db, type Logger, type Redis } from '@scale/common';

export type InventoryStrategy = 'db' | 'redis';

export type ReserveResult =
  | { status: 'reserved'; priceCents: number; replay: boolean }
  | { status: 'sold_out' }
  | { status: 'not_found' }
  | { status: 'released' };

/**
 * Redis "admission gate" (strategy=redis). Atomically:
 *  - if this order already passed the gate -> 2 (replay, don't count it twice)
 *  - if counter missing -> -1 (caller initializes it from the DB)
 *  - if not enough tickets -> 0 (reject WITHOUT touching Postgres)
 *  - else decrement and remember the order -> 1
 * Keys use a {hash tag} so both keys land on the same Redis Cluster slot (Lua needs that).
 */
const GATE_LUA = `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 2 end
local cur = redis.call('GET', KEYS[1])
if not cur then return -1 end
if tonumber(cur) < tonumber(ARGV[2]) then return 0 end
redis.call('DECRBY', KEYS[1], ARGV[2])
redis.call('SADD', KEYS[2], ARGV[1])
return 1
`;

const UNGATE_LUA = `
if redis.call('SREM', KEYS[2], ARGV[1]) == 1 then
  redis.call('INCRBY', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

type GateRedis = Redis & {
  invGate: (countKey: string, ordersKey: string, orderId: string, qty: number) => Promise<number>;
  invUngate: (countKey: string, ordersKey: string, orderId: string, qty: number) => Promise<number>;
};

const keys = (eventId: string) => [`inv:{${eventId}}:count`, `inv:{${eventId}}:orders`] as const;

/**
 * Inventory = the strongly consistent part of the system. Two strategies to compare under load:
 *
 *  db    -> one conditional UPDATE per request on the event row. Correct and simple, but during a
 *           flash sale thousands of transactions queue on the SAME row lock -> latency explodes.
 *  redis -> Redis gate first. Only requests that can still succeed reach Postgres; the rest
 *           get "sold out" in ~1ms. Postgres stays the source of truth (it re-checks).
 */
export class Inventory {
  private readonly results = counter('inventory_reservations_total', 'Reservation attempts', ['strategy', 'result']);
  private readonly latency = histogram('inventory_reserve_duration_seconds', 'Reservation latency', ['strategy']);
  private readonly redis: GateRedis;

  constructor(
    private readonly db: Db,
    redis: Redis,
    private readonly strategy: InventoryStrategy,
    private readonly log: Logger,
  ) {
    redis.defineCommand('invGate', { numberOfKeys: 2, lua: GATE_LUA });
    redis.defineCommand('invUngate', { numberOfKeys: 2, lua: UNGATE_LUA });
    this.redis = redis as GateRedis;
  }

  async reserve(orderId: string, eventId: string, quantity: number): Promise<ReserveResult> {
    const end = this.latency.startTimer({ strategy: this.strategy });
    try {
      const result = this.strategy === 'redis'
        ? await this.reserveWithGate(orderId, eventId, quantity)
        : await this.reserveInDb(orderId, eventId, quantity);
      this.results.inc({ strategy: this.strategy, result: result.status });
      return result;
    } catch (err) {
      this.results.inc({ strategy: this.strategy, result: 'error' });
      throw err;
    } finally {
      end();
    }
  }

  private async reserveWithGate(orderId: string, eventId: string, quantity: number): Promise<ReserveResult> {
    const [countKey, ordersKey] = keys(eventId);
    let gate: number;
    try {
      gate = await this.redis.invGate(countKey, ordersKey, orderId, quantity);
      if (gate === -1) {
        await this.initGate(eventId);
        gate = await this.redis.invGate(countKey, ordersKey, orderId, quantity);
      }
    } catch (err) {
      // Redis is down: degrade to the DB-only path (slower, still correct).
      this.log.warn({ err: (err as Error).message }, 'inventory gate unavailable, falling back to db');
      return this.reserveInDb(orderId, eventId, quantity);
    }
    if (gate === 0) return { status: 'sold_out' };
    if (gate === -1) return { status: 'not_found' };

    try {
      const result = await this.reserveInDb(orderId, eventId, quantity);
      // The gate let us in, but Postgres said no -> give the gate token back.
      if (result.status !== 'reserved' && gate === 1) await this.ungate(eventId, orderId, quantity);
      return result;
    } catch (err) {
      if (gate === 1) await this.ungate(eventId, orderId, quantity);
      throw err;
    }
  }

  /** Initialize the Redis counter from Postgres. SET NX = only the first caller wins. */
  private async initGate(eventId: string): Promise<void> {
    const { rows } = await this.db.write.query<{ available: number }>('SELECT available FROM events WHERE id = $1', [eventId]);
    if (rows.length === 0) return;
    const [countKey] = keys(eventId);
    await this.redis.set(countKey, rows[0]!.available, 'NX');
  }

  async ungate(eventId: string, orderId: string, quantity: number): Promise<void> {
    if (this.strategy !== 'redis') return;
    const [countKey, ordersKey] = keys(eventId);
    await this.redis.invUngate(countKey, ordersKey, orderId, quantity).catch((err: Error) => {
      this.log.warn({ err: err.message, eventId, orderId }, 'failed to return gate token');
    });
  }

  async seedGate(eventId: string, available: number): Promise<void> {
    if (this.strategy !== 'redis') return;
    const [countKey] = keys(eventId);
    await this.redis.set(countKey, available).catch(() => undefined);
  }

  /**
   * Source of truth. A conditional UPDATE is atomic: no "read available, then write" race.
   *   UPDATE ... SET available = available - q WHERE id = ? AND available >= q
   * 0 rows updated = sold out (or missing). The reservation row (PK = order_id) makes it idempotent.
   */
  private async reserveInDb(orderId: string, eventId: string, quantity: number): Promise<ReserveResult> {
    try {
      return await this.db.tx(async (c) => {
        const existing = await this.findReservation(c, orderId);
        if (existing) return existing;

        const upd = await c.query<{ price_cents: number }>(
          `UPDATE events SET available = available - $2, updated_at = now()
            WHERE id = $1 AND available >= $2
          RETURNING price_cents`,
          [eventId, quantity],
        );
        if (upd.rowCount === 0) {
          const ev = await c.query('SELECT 1 FROM events WHERE id = $1', [eventId]);
          return { status: ev.rowCount ? 'sold_out' : 'not_found' } as ReserveResult;
        }
        await c.query(
          `INSERT INTO reservations (order_id, event_id, quantity, status) VALUES ($1, $2, $3, 'ACTIVE')`,
          [orderId, eventId, quantity],
        );
        return { status: 'reserved', priceCents: upd.rows[0]!.price_cents, replay: false } as ReserveResult;
      });
    } catch (err) {
      // Two concurrent requests for the same order: the loser hits the PK. Its transaction
      // rolled back (so its decrement is undone) -> just return what the winner stored.
      if (pgErrorCode(err) === PgErrors.uniqueViolation) {
        const existing = await this.findReservation(this.db.write, orderId);
        if (existing) return existing;
      }
      throw err;
    }
  }

  private async findReservation(c: pg.PoolClient | pg.Pool, orderId: string): Promise<ReserveResult | null> {
    const { rows } = await c.query<{ status: string; price_cents: number }>(
      `SELECT r.status, e.price_cents FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.order_id = $1`,
      [orderId],
    );
    if (rows.length === 0) return null;
    if (rows[0]!.status === 'RELEASED') return { status: 'released' };
    return { status: 'reserved', priceCents: rows[0]!.price_cents, replay: true };
  }

  /**
   * Compensation (saga): give tickets back when an order is cancelled.
   * If the cancel arrives BEFORE the reservation (e.g. orders timed out waiting for us, cancelled,
   * and our reserve call was still running), we write a RELEASED "tombstone" so the late
   * reserve call sees it and does nothing.
   */
  async release(c: pg.PoolClient, orderId: string, eventId: string): Promise<{ eventId: string; quantity: number } | null> {
    const { rows } = await c.query<{ event_id: string; quantity: number }>(
      `UPDATE reservations SET status = 'RELEASED', updated_at = now()
        WHERE order_id = $1 AND status = 'ACTIVE'
      RETURNING event_id, quantity`,
      [orderId],
    );
    if (rows.length === 0) {
      await c.query(
        `INSERT INTO reservations (order_id, event_id, quantity, status) VALUES ($1, $2, 0, 'RELEASED')
         ON CONFLICT (order_id) DO NOTHING`,
        [orderId, eventId],
      );
      return null;
    }
    const { event_id, quantity } = rows[0]!;
    await c.query('UPDATE events SET available = available + $2, updated_at = now() WHERE id = $1', [event_id, quantity]);
    return { eventId: event_id, quantity };
  }

  async confirm(c: pg.PoolClient, orderId: string): Promise<void> {
    await c.query(
      `UPDATE reservations SET status = 'CONFIRMED', updated_at = now() WHERE order_id = $1 AND status = 'ACTIVE'`,
      [orderId],
    );
  }
}

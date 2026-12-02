import type pg from 'pg';
import type { Db } from './db';

/**
 * "Idempotent consumer" / inbox pattern.
 * Kafka delivers at-least-once, so the same event can arrive twice (rebalance, retry, crash
 * before offset commit). We record the event id in the SAME transaction as the side effects:
 * either both happen or neither does. A duplicate hits the primary key and is skipped.
 *
 * Returns false if the event was already processed.
 */
export async function processOnce(
  db: Db,
  consumer: string,
  eventId: string,
  fn: (client: pg.PoolClient) => Promise<void>,
): Promise<boolean> {
  return db.tx(async (client) => {
    const res = await client.query(
      'INSERT INTO processed_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [consumer, eventId],
    );
    if (res.rowCount === 0) return false;
    await fn(client);
    return true;
  });
}

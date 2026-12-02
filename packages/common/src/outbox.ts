import type pg from 'pg';
import { context, propagation } from '@opentelemetry/api';
import type { Producer } from 'kafkajs';
import type { EventEnvelope } from './contracts';
import type { Db } from './db';
import { envInt } from './config';
import { uuidv7 } from './ids';
import type { Logger } from './logger';
import { counter, gauge, histogram } from './metrics';
import { sleep } from './time';

/**
 * TRANSACTIONAL OUTBOX
 * Problem ("dual write"): we must update our DB AND publish an event. If we commit and then
 * crash before publishing, the event is lost. If we publish first and the commit fails, we
 * announced something that never happened.
 * Solution: write the event into an `outbox` table in the SAME transaction as the business
 * change. A background relay reads the table and publishes to Kafka (at-least-once).
 */
export async function enqueueEvent<T>(
  client: pg.PoolClient,
  args: { topic: string; key: string; type: string; source: string; data: T },
): Promise<EventEnvelope<T>> {
  const envelope: EventEnvelope<T> = {
    id: uuidv7(),
    type: args.type,
    source: args.source,
    occurredAt: new Date().toISOString(),
    data: args.data,
  };
  const traceContext: Record<string, string> = {};
  propagation.inject(context.active(), traceContext);
  if (Object.keys(traceContext).length > 0) envelope.traceContext = traceContext;
  await client.query('INSERT INTO outbox (event_id, topic, key, type, payload) VALUES ($1, $2, $3, $4, $5)', [
    envelope.id,
    args.topic,
    args.key,
    args.type,
    JSON.stringify(envelope),
  ]);
  return envelope;
}

export interface OutboxRelay {
  stop: () => Promise<void>;
}

interface OutboxRow {
  id: number;
  event_id: string;
  topic: string;
  key: string;
  type: string;
  payload: unknown;
}

/**
 * Relay with LEADER ELECTION through a Postgres advisory lock: every replica runs the loop,
 * but only the one holding the lock publishes. This keeps events in order (per key) and avoids
 * double publishing. If the leader dies, its DB session ends, the lock is freed, a standby takes over.
 * Trade-off: one relay = a throughput ceiling. See docs/SCALING-PLAYBOOK.md for how to shard it.
 */
export function startOutboxRelay(opts: { db: Db; producer: Producer; log: Logger; lockId: number }): OutboxRelay {
  const batchSize = envInt('OUTBOX_BATCH_SIZE', 200);
  const pollMs = envInt('OUTBOX_POLL_MS', 50);
  const published = counter('outbox_published_total', 'Events published from the outbox', ['topic']);
  const batchDuration = histogram('outbox_batch_duration_seconds', 'Time to publish one outbox batch');
  const leaderGauge = gauge('outbox_relay_leader', '1 if this replica is the outbox relay leader');
  const backlogGauge = gauge('outbox_backlog', 'Unpublished outbox rows (only reported by the leader)');
  const log = opts.log.child({ component: 'outbox-relay' });

  let stopped = false;
  let leader: pg.PoolClient | null = null;
  let lastMaintenance = 0;
  leaderGauge.set(0);

  const dropLeadership = (destroy: boolean) => {
    if (leader) {
      leader.release(destroy ? new Error('outbox relay reset') : undefined);
      leader = null;
    }
    leaderGauge.set(0);
  };

  const tryBecomeLeader = async (): Promise<boolean> => {
    const client = await opts.db.write.connect();
    const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [opts.lockId]);
    if (!rows[0]?.ok) {
      client.release();
      return false;
    }
    leader = client;
    leaderGauge.set(1);
    log.info('became outbox relay leader');
    return true;
  };

  const publishBatch = async (client: pg.PoolClient): Promise<number> => {
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, event_id, topic, key, type, payload FROM outbox
        WHERE published_at IS NULL ORDER BY id LIMIT $1`,
      [batchSize],
    );
    if (rows.length === 0) return 0;
    const end = batchDuration.startTimer();
    const byTopic = new Map<string, OutboxRow[]>();
    for (const row of rows) byTopic.set(row.topic, [...(byTopic.get(row.topic) ?? []), row]);
    await opts.producer.sendBatch({
      acks: -1,
      topicMessages: [...byTopic.entries()].map(([topic, msgs]) => ({
        topic,
        messages: msgs.map((m) => ({
          // Same key -> same partition -> consumers see events of one order IN ORDER.
          key: m.key,
          value: JSON.stringify(m.payload),
          headers: { 'event-type': m.type, 'event-id': m.event_id },
        })),
      })),
    });
    // If we crash right here, the batch is published again on restart -> consumers must be idempotent.
    await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])', [rows.map((r) => r.id)]);
    for (const [topic, msgs] of byTopic) published.inc({ topic }, msgs.length);
    end();
    return rows.length;
  };

  const maintenance = async (client: pg.PoolClient) => {
    if (Date.now() - lastMaintenance < 10_000) return;
    lastMaintenance = Date.now();
    const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL');
    backlogGauge.set(rows[0]?.n ?? 0);
    // Keep the table small. Published rows are only kept for debugging.
    await client.query(`DELETE FROM outbox WHERE published_at < now() - interval '1 hour'`);
  };

  const loop = async () => {
    while (!stopped) {
      try {
        if (!leader && !(await tryBecomeLeader())) {
          await sleep(2000); // standby
          continue;
        }
        const n = await publishBatch(leader!);
        await maintenance(leader!);
        if (n < batchSize) await sleep(pollMs);
      } catch (err) {
        log.error({ err }, 'outbox relay error');
        dropLeadership(true);
        await sleep(1000);
      }
    }
    dropLeadership(false);
  };

  const done = loop();
  return {
    stop: async () => {
      stopped = true;
      await done;
    },
  };
}

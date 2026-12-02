import { join } from 'node:path';
import {
  COMMON_MIGRATIONS_DIR,
  counter,
  createDb,
  createHttpServer,
  createKafka,
  createLogger,
  createProducer,
  env,
  envFloat,
  envInt,
  EventTypes,
  processOnce,
  registerShutdown,
  runConsumer,
  runMigrations,
  sleep,
  Topics,
  uuidv7,
  type EventEnvelope,
  type OrderCancelled,
  type OrderConfirmed,
} from '@scale/common';

const SERVICE = 'notifications';

/**
 * A pure event-driven worker: no public API, it only reacts to events.
 * Shows retries + DLQ: set NOTIFY_FAILURE_RATE=0.5 and watch kafka_messages_consumed_total{result="dlq"}.
 */
async function main() {
  const log = createLogger(SERVICE);
  const db = createDb({ url: env('DATABASE_URL'), service: SERVICE, log });
  await runMigrations(db.write, [COMMON_MIGRATIONS_DIR, join(__dirname, '..', 'migrations')], log);
  const failureRate = envFloat('NOTIFY_FAILURE_RATE', 0.01);
  const sent = counter('notifications_sent_total', 'Notifications sent', ['template']);

  /** Fake email provider. Note: if it succeeds but our COMMIT fails, the user gets the email twice. */
  const sendEmail = async (userId: string, template: string, data: unknown) => {
    await sleep(20);
    if (Math.random() < failureRate) throw new Error('email provider unavailable');
    log.info({ userId, template, data }, 'email sent');
  };

  const notify = (template: string) => async (event: EventEnvelope) => {
    const data = event.data as OrderConfirmed | OrderCancelled;
    await processOnce(db, `${SERVICE}-orders`, event.id, async (c) => {
      await c.query(
        'INSERT INTO notifications (id, user_id, order_id, channel, template, payload) VALUES ($1, $2, $3, $4, $5, $6)',
        [uuidv7(), data.userId, data.orderId, 'email', template, JSON.stringify(data)],
      );
      await sendEmail(data.userId, template, data);
    });
    sent.inc({ template });
  };

  const server = await createHttpServer({
    service: SERVICE,
    logger: log,
    readiness: [{ name: 'postgres', check: () => db.write.query('SELECT 1') }],
  });
  server.app.get<{ Querystring: { userId: string } }>(
    '/notifications',
    { schema: { querystring: { type: 'object', required: ['userId'], properties: { userId: { type: 'string' } } } } },
    async (req) => {
      const { rows } = await db.read.query(
        'SELECT * FROM notifications WHERE user_id = $1 ORDER BY sent_at DESC LIMIT 50',
        [req.query.userId],
      );
      return { items: rows };
    },
  );

  // Serve HTTP BEFORE joining the Kafka consumer group: after a crash, joining can wait for the
  // old member's session timeout (~30s). Health checks and APIs must not be down that long.
  await server.listen();

  const kafka = createKafka(SERVICE, log);
  const producer = await createProducer(kafka);
  const consumer = await runConsumer({
    kafka,
    groupId: `${SERVICE}-orders`,
    topics: [Topics.orders],
    log,
    dlqProducer: producer,
    handlers: {
      [EventTypes.OrderConfirmed]: notify('order_confirmed'),
      [EventTypes.OrderCancelled]: notify('order_cancelled'),
    },
  });

  registerShutdown(
    log,
    { drainDelayMs: envInt('SHUTDOWN_DRAIN_DELAY_MS', 5000), timeoutMs: 25_000, markNotReady: server.markNotReady },
    [
      { name: 'http', run: () => server.app.close() },
      { name: 'consumer', run: () => consumer.stop() },
      { name: 'producer', run: () => producer.disconnect() },
      { name: 'db', run: () => db.close() },
    ],
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { join } from 'node:path';
import {
  COMMON_MIGRATIONS_DIR,
  createDb,
  createHttpServer,
  createKafka,
  createLogger,
  createProducer,
  env,
  envInt,
  envOptional,
  EventTypes,
  jitter,
  registerShutdown,
  runConsumer,
  runMigrations,
  sleep,
  startOutboxRelay,
  Topics,
  type EventEnvelope,
  type PaymentFailed,
  type PaymentSucceeded,
} from '@scale/common';
import { CatalogClient } from './catalog-client';
import { OrderService } from './orders';
import { registerRoutes } from './routes';

const SERVICE = 'orders';

async function main() {
  const log = createLogger(SERVICE);
  const db = createDb({ url: env('DATABASE_URL'), readUrl: envOptional('DATABASE_READ_URL'), service: SERVICE, log });
  await runMigrations(db.write, [COMMON_MIGRATIONS_DIR, join(__dirname, '..', 'migrations')], log);

  const catalog = new CatalogClient(env('CATALOG_URL', 'http://localhost:3001'), log);
  const orders = new OrderService(db, catalog, log);

  const server = await createHttpServer({
    service: SERVICE,
    logger: log,
    readiness: [{ name: 'postgres', check: () => db.write.query('SELECT 1') }],
  });
  registerRoutes(server.app, orders);

  // Serve HTTP BEFORE joining the Kafka consumer group: after a crash, joining can wait for the
  // old member's session timeout (~30s). Health checks and APIs must not be down that long.
  await server.listen();

  const kafka = createKafka(SERVICE, log);
  const producer = await createProducer(kafka);
  const relay = startOutboxRelay({ db, producer, log, lockId: 1_000_002 });

  const consumerName = `${SERVICE}-payments`;
  const consumer = await runConsumer({
    kafka,
    groupId: consumerName,
    topics: [Topics.payments],
    log,
    dlqProducer: producer,
    handlers: {
      [EventTypes.PaymentSucceeded]: (e) => orders.onPaymentSucceeded(e as EventEnvelope<PaymentSucceeded>, consumerName),
      [EventTypes.PaymentFailed]: (e) => orders.onPaymentFailed(e as EventEnvelope<PaymentFailed>, consumerName),
    },
  });

  // Reaper loop (every replica runs it; SKIP LOCKED splits the work).
  let reaping = true;
  void (async () => {
    const pendingTimeout = envInt('ORDER_PENDING_TIMEOUT_SEC', 30);
    const paymentTimeout = envInt('ORDER_PAYMENT_TIMEOUT_SEC', 300);
    while (reaping) {
      await sleep(jitter(envInt('REAPER_INTERVAL_MS', 10_000)));
      if (!reaping) break;
      try {
        await orders.reapStuck('PENDING', pendingTimeout, 'stuck_pending');
        await orders.reapStuck('RESERVED', paymentTimeout, 'payment_timeout');
      } catch (err) {
        log.error({ err }, 'reaper failed');
      }
    }
  })();

  registerShutdown(
    log,
    { drainDelayMs: envInt('SHUTDOWN_DRAIN_DELAY_MS', 5000), timeoutMs: 25_000, markNotReady: server.markNotReady },
    [
      { name: 'http', run: () => server.app.close() },
      { name: 'consumer', run: () => consumer.stop() },
      { name: 'reaper', run: () => { reaping = false; } },
      { name: 'outbox-relay', run: () => relay.stop() },
      { name: 'producer', run: () => producer.disconnect() },
      { name: 'db', run: () => db.close() },
    ],
  );

}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

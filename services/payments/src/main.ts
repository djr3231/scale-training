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
  EventTypes,
  isUuid,
  notFound,
  registerShutdown,
  runConsumer,
  runMigrations,
  startOutboxRelay,
  Topics,
  type EventEnvelope,
  type OrderCreated,
} from '@scale/common';
import { PaymentService } from './payments';
import { FakePaymentProvider } from './provider';

const SERVICE = 'payments';

async function main() {
  const log = createLogger(SERVICE);
  const db = createDb({ url: env('DATABASE_URL'), service: SERVICE, log });
  await runMigrations(db.write, [COMMON_MIGRATIONS_DIR, join(__dirname, '..', 'migrations')], log);
  const payments = new PaymentService(db, new FakePaymentProvider(), log);

  const server = await createHttpServer({
    service: SERVICE,
    logger: log,
    readiness: [{ name: 'postgres', check: () => db.write.query('SELECT 1') }],
  });
  // Internal/debug endpoint (not exposed by the gateway).
  server.app.get<{ Params: { orderId: string } }>('/payments/by-order/:orderId', async (req) => {
    if (!isUuid(req.params.orderId)) throw notFound();
    const p = await payments.getByOrder(req.params.orderId);
    if (!p) throw notFound('Payment not found');
    return p;
  });

  // Serve HTTP BEFORE joining the Kafka consumer group: after a crash, joining can wait for the
  // old member's session timeout (~30s). Health checks and APIs must not be down that long.
  await server.listen();

  const kafka = createKafka(SERVICE, log);
  const producer = await createProducer(kafka);
  const relay = startOutboxRelay({ db, producer, log, lockId: 1_000_003 });
  const consumer = await runConsumer({
    kafka,
    groupId: `${SERVICE}-orders`,
    topics: [Topics.orders],
    log,
    dlqProducer: producer,
    handlers: {
      [EventTypes.OrderCreated]: (e) => payments.handleOrderCreated(e as EventEnvelope<OrderCreated>),
    },
  });

  registerShutdown(
    log,
    { drainDelayMs: envInt('SHUTDOWN_DRAIN_DELAY_MS', 5000), timeoutMs: 25_000, markNotReady: server.markNotReady },
    [
      { name: 'http', run: () => server.app.close() },
      { name: 'consumer', run: () => consumer.stop() },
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

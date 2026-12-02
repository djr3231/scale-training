import { join } from 'node:path';
import {
  Cache,
  COMMON_MIGRATIONS_DIR,
  createDb,
  createHttpServer,
  createKafka,
  createLogger,
  createProducer,
  createRedis,
  env,
  envInt,
  envOptional,
  EventTypes,
  processOnce,
  registerShutdown,
  runConsumer,
  runMigrations,
  Topics,
  type OrderCancelled,
  type OrderConfirmed,
} from '@scale/common';
import { Inventory, type InventoryStrategy } from './inventory';
import { registerRoutes } from './routes';

const SERVICE = 'catalog';

async function main() {
  const log = createLogger(SERVICE);
  const db = createDb({ url: env('DATABASE_URL'), readUrl: envOptional('DATABASE_READ_URL'), service: SERVICE, log });
  await runMigrations(db.write, [COMMON_MIGRATIONS_DIR, join(__dirname, '..', 'migrations')], log);
  const redis = createRedis(env('REDIS_URL', 'redis://localhost:6379'), log);

  const strategy = env('INVENTORY_STRATEGY', 'redis') as InventoryStrategy;
  const inventory = new Inventory(db, redis, strategy, log);
  const eventCache = new Cache(redis, 'event', envInt('EVENT_CACHE_TTL_SEC', 5), log);
  const listCache = new Cache(redis, 'event-list', envInt('EVENT_LIST_CACHE_TTL_SEC', 5), log);

  const server = await createHttpServer({
    service: SERVICE,
    logger: log,
    readiness: [
      { name: 'postgres', check: () => db.write.query('SELECT 1') },
      { name: 'redis', check: () => redis.ping() },
    ],
  });
  registerRoutes(server.app, { db, inventory, eventCache, listCache });

  // Serve HTTP BEFORE joining the Kafka consumer group: after a crash, joining can wait for the
  // old member's session timeout (~30s). Health checks and APIs must not be down that long.
  await server.listen();

  // Saga participant: react to order outcomes.
  const kafka = createKafka(SERVICE, log);
  const producer = await createProducer(kafka);
  const consumerName = `${SERVICE}-orders`;
  const consumer = await runConsumer({
    kafka,
    groupId: consumerName,
    topics: [Topics.orders],
    log,
    dlqProducer: producer,
    handlers: {
      [EventTypes.OrderCancelled]: async (event) => {
        const data = event.data as OrderCancelled;
        let released: { eventId: string; quantity: number } | null = null;
        await processOnce(db, consumerName, event.id, async (c) => {
          released = await inventory.release(c, data.orderId, data.eventId);
        });
        // After COMMIT: give the tickets back to the Redis gate as well.
        if (released) {
          const r = released as { eventId: string; quantity: number };
          await inventory.ungate(r.eventId, data.orderId, r.quantity);
          await eventCache.invalidate(r.eventId);
        }
      },
      [EventTypes.OrderConfirmed]: async (event) => {
        const data = event.data as OrderConfirmed;
        await processOnce(db, consumerName, event.id, (c) => inventory.confirm(c, data.orderId));
      },
    },
  });

  registerShutdown(
    log,
    { drainDelayMs: envInt('SHUTDOWN_DRAIN_DELAY_MS', 5000), timeoutMs: 25_000, markNotReady: server.markNotReady },
    [
      { name: 'http', run: () => server.app.close() },
      { name: 'consumer', run: () => consumer.stop() },
      { name: 'producer', run: () => producer.disconnect() },
      { name: 'redis', run: () => redis.quit() },
      { name: 'db', run: () => db.close() },
    ],
  );

  log.info({ strategy }, 'catalog started');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { envInt } from './config';
import type { Logger } from './logger';
import { gauge } from './metrics';

// COUNT(*) and BIGINT come back as strings by default (they can exceed 2^53). Fine for this app.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));

export type Queryable = pg.Pool | pg.PoolClient;

export interface Db {
  /** Primary: all writes and reads that must see the latest data. */
  write: pg.Pool;
  /** Read replica if DATABASE_READ_URL is set, otherwise the primary. Replica reads can be stale (replication lag)! */
  read: pg.Pool;
  tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbOptions {
  url: string;
  readUrl?: string;
  service: string;
  log: Logger;
}

function makePool(connectionString: string, service: string, role: string, log: Logger): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    // Pool size per process. Total DB connections = replicas x pool size. With 20 pods x 20 = 400
    // connections you hit Postgres limits fast -> this is where PgBouncer/RDS Proxy comes in.
    max: envInt('DB_POOL_MAX', 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: envInt('DB_CONNECT_TIMEOUT_MS', 3_000),
    // Server-side guard against runaway queries.
    statement_timeout: envInt('DB_STATEMENT_TIMEOUT_MS', 5_000),
    application_name: `${service}-${role}`,
  });
  pool.on('error', (err) => log.error({ err, role }, 'idle postgres client error'));
  return pool;
}

export function createDb(opts: DbOptions): Db {
  const write = makePool(opts.url, opts.service, 'primary', opts.log);
  const read = opts.readUrl ? makePool(opts.readUrl, opts.service, 'replica', opts.log) : write;

  const poolGauge = gauge('db_pool_connections', 'Postgres pool connections', ['role', 'state']);
  const update = () => {
    for (const [role, pool] of [['primary', write], ['replica', read]] as const) {
      if (role === 'replica' && read === write) continue;
      poolGauge.set({ role, state: 'total' }, pool.totalCount);
      poolGauge.set({ role, state: 'idle' }, pool.idleCount);
      // waiting > 0 means requests are queueing for a connection: pool too small or queries too slow.
      poolGauge.set({ role, state: 'waiting' }, pool.waitingCount);
    }
  };
  const timer = setInterval(update, 2000);
  timer.unref();

  return {
    write,
    read,
    async tx(fn) {
      const client = await write.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      clearInterval(timer);
      await write.end();
      if (read !== write) await read.end();
    },
  };
}

/** Postgres error codes we react to. */
export const PgErrors = {
  uniqueViolation: '23505',
  checkViolation: '23514',
  serializationFailure: '40001',
  deadlockDetected: '40P01',
} as const;

export function pgErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

const MIGRATION_LOCK_ID = 7_270_001;

/**
 * Applies *.sql files in name order, once each. Many replicas start at the same time during a
 * deploy, so we take a Postgres advisory lock: only one pod migrates, the others wait.
 * (Bigger teams usually run migrations as a separate deploy step / Kubernetes Job.)
 */
export async function runMigrations(pool: pg.Pool, dirs: string[], log: Logger): Promise<void> {
  const files = dirs
    .filter((d) => existsSync(d))
    .flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => ({ name: f, path: join(dir, f) })))
    .sort((a, b) => a.name.localeCompare(b.name));

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));
    for (const file of files) {
      if (applied.has(file.name)) continue;
      log.info({ migration: file.name }, 'applying migration');
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(file.path, 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file.name]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}

/** Common tables (outbox + processed_messages) live in packages/common/migrations. */
export const COMMON_MIGRATIONS_DIR = join(__dirname, '..', 'migrations');

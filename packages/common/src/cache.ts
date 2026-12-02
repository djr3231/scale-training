import type { Redis } from 'ioredis';
import type { Logger } from './logger';
import { counter } from './metrics';
import { jitter } from './time';

const NULL_MARKER = '__null__';

/**
 * Cache-aside (lazy loading) with three classic protections:
 *  1. TTL jitter        -> keys written together don't expire together (avalanche).
 *  2. Request coalescing ("singleflight") -> when a hot key expires, only ONE request per
 *     process goes to the DB; the others await the same promise (stampede / dog-piling).
 *  3. Negative caching  -> "not found" is cached briefly, so requests for missing ids
 *     don't all hit the DB (cache penetration).
 * Redis errors are not fatal: we fall back to the DB (fail open).
 */
export class Cache {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly requests = counter('cache_requests_total', 'Cache lookups', ['cache', 'result']);

  constructor(
    private readonly redis: Pick<Redis, 'get' | 'set' | 'del'>,
    private readonly name: string,
    private readonly ttlSeconds: number,
    private readonly log: Logger,
    private readonly negativeTtlSeconds = 2,
  ) {}

  async getOrLoad<T>(key: string, loader: () => Promise<T | null>): Promise<T | null> {
    const fullKey = `cache:${this.name}:${key}`;
    try {
      const hit = await this.redis.get(fullKey);
      if (hit !== null) {
        this.requests.inc({ cache: this.name, result: 'hit' });
        return hit === NULL_MARKER ? null : (JSON.parse(hit) as T);
      }
      this.requests.inc({ cache: this.name, result: 'miss' });
    } catch (err) {
      this.requests.inc({ cache: this.name, result: 'error' });
      this.log.debug({ err }, 'cache read failed, falling back to loader');
    }

    const existing = this.inflight.get(fullKey);
    if (existing) {
      this.requests.inc({ cache: this.name, result: 'coalesced' });
      return existing as Promise<T | null>;
    }
    const promise = (async () => {
      const value = await loader();
      const ttl = value === null ? this.negativeTtlSeconds : jitter(this.ttlSeconds, 0.2);
      this.redis.set(fullKey, value === null ? NULL_MARKER : JSON.stringify(value), 'EX', Math.max(1, ttl)).catch(() => undefined);
      return value;
    })().finally(() => this.inflight.delete(fullKey));
    this.inflight.set(fullKey, promise);
    return promise;
  }

  async invalidate(key: string): Promise<void> {
    await this.redis.del(`cache:${this.name}:${key}`).catch(() => undefined);
  }
}

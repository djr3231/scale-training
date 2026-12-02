import { describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { Cache } from '../src/cache';

class FakeRedis {
  store = new Map<string, string>();
  failing = false;
  async get(k: string) {
    if (this.failing) throw new Error('redis down');
    return this.store.get(k) ?? null;
  }
  async set(k: string, v: string) {
    if (this.failing) throw new Error('redis down');
    this.store.set(k, v);
    return 'OK';
  }
  async del(k: string) {
    this.store.delete(k);
    return 1;
  }
}

const log = pino({ level: 'silent' });

describe('Cache', () => {
  it('loads once, then serves from cache', async () => {
    const redis = new FakeRedis();
    const cache = new Cache(redis as never, 't1', 10, log);
    let loads = 0;
    const loader = async () => { loads++; return { v: 1 }; };
    expect(await cache.getOrLoad('a', loader)).toEqual({ v: 1 });
    expect(await cache.getOrLoad('a', loader)).toEqual({ v: 1 });
    expect(loads).toBe(1);
  });

  it('coalesces concurrent misses into one load (stampede protection)', async () => {
    const redis = new FakeRedis();
    const cache = new Cache(redis as never, 't2', 10, log);
    let loads = 0;
    const loader = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 20));
      return 42;
    };
    const results = await Promise.all(Array.from({ length: 50 }, () => cache.getOrLoad('hot', loader)));
    expect(results.every((r) => r === 42)).toBe(true);
    expect(loads).toBe(1);
  });

  it('caches "not found" (negative caching)', async () => {
    const redis = new FakeRedis();
    const cache = new Cache(redis as never, 't3', 10, log);
    let loads = 0;
    const loader = async () => { loads++; return null; };
    expect(await cache.getOrLoad('missing', loader)).toBeNull();
    expect(await cache.getOrLoad('missing', loader)).toBeNull();
    expect(loads).toBe(1);
  });

  it('falls back to the loader when redis is down (fail open)', async () => {
    const redis = new FakeRedis();
    redis.failing = true;
    const cache = new Cache(redis as never, 't4', 10, log);
    expect(await cache.getOrLoad('a', async () => 'db')).toBe('db');
  });
});

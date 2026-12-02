import { Redis } from 'ioredis';
import { envInt } from './config';
import type { Logger } from './logger';

export type { Redis };

/**
 * Redis client tuned to FAIL FAST. Redis is used as a cache / rate limiter / gate;
 * when it is slow or down, callers decide to "fail open" (skip it) instead of hanging.
 */
export function createRedis(url: string, log: Logger): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    commandTimeout: envInt('REDIS_COMMAND_TIMEOUT_MS', 500),
    connectTimeout: 3000,
    enableAutoPipelining: true, // batches commands issued in the same tick -> fewer round trips
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
  let lastLog = 0;
  redis.on('error', (err) => {
    // Avoid log storms while Redis is down.
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      log.warn({ err: err.message }, 'redis error');
    }
  });
  return redis;
}

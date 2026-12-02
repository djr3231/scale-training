import type { Redis } from '@scale/common';
import { counter } from '@scale/common';

/**
 * Distributed TOKEN BUCKET in Redis (one Lua script = atomic, one round trip).
 * Why Redis and not in memory? With N gateway replicas, an in-memory limiter allows N x the limit.
 * Why Redis TIME and not Date.now()? Replica clocks drift; Redis gives one clock for everyone.
 *
 * Bucket: holds up to `burst` tokens, refills at `ratePerSec`. Each request takes 1 token.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then tokens = burst; ts = now end
local elapsed = math.max(0, now - ts)
tokens = math.min(burst, tokens + (elapsed * rate / 1000))
local allowed = 0
local retry_ms = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry_ms = math.ceil((cost - tokens) * 1000 / rate)
end
redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', key, math.ceil(burst * 1000 / rate) + 1000)
return { allowed, math.floor(tokens), retry_ms }
`;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  limit: number;
}

export class RateLimiter {
  private readonly decisions = counter('rate_limiter_decisions_total', 'Rate limiter decisions', ['result']);

  constructor(
    private readonly redis: Redis,
    private readonly ratePerSec: number,
    private readonly burst: number,
  ) {
    redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
  }

  async consume(key: string, cost = 1): Promise<RateLimitResult> {
    try {
      const [allowed, remaining, retryMs] = (await (
        this.redis as unknown as { tokenBucket: (...args: unknown[]) => Promise<number[]> }
      ).tokenBucket(`rl:${key}`, this.ratePerSec, this.burst, cost)) as [number, number, number];
      this.decisions.inc({ result: allowed === 1 ? 'allowed' : 'limited' });
      return { allowed: allowed === 1, remaining, retryAfterMs: retryMs, limit: this.burst };
    } catch {
      // FAIL OPEN: if Redis is down we prefer serving traffic over rejecting everyone.
      // (A payment API might choose fail-closed instead. It's a business decision.)
      this.decisions.inc({ result: 'error_fail_open' });
      return { allowed: true, remaining: this.burst, retryAfterMs: 0, limit: this.burst };
    }
  }
}

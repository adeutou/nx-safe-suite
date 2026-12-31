import type { LockStore, RateLimitResult, RateLimiterStore } from "./types";

/**
 * The only Redis capability needed: running a Lua script, which Redis executes
 * atomically. `@upstash/redis` clients match this signature directly; wrap
 * other clients with `fromIoredis` or `fromNodeRedis`.
 */
export interface RedisScriptClient {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

/** Adapts an `ioredis` client. */
export function fromIoredis(client: {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}): RedisScriptClient {
  return { eval: (script, keys, args) => client.eval(script, keys.length, ...keys, ...args) };
}

/** Adapts a `redis` (node-redis v4+) client. */
export function fromNodeRedis(client: {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}): RedisScriptClient {
  return { eval: (script, keys, args) => client.eval(script, { keys, arguments: args }) };
}

// INCR and PEXPIRE in one script: a crash between the two can't leave a counter
// without expiry. `ttl < 0` also repairs a key that somehow lost its expiry.
const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

const ACQUIRE_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
return 0
`;

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Redis expects whole milliseconds of at least 1. */
function wholeMs(ms: number): string {
  return String(Math.max(1, Math.ceil(ms)));
}

/** Distributed fixed-window rate limiter, atomic across instances. */
export class RedisRateLimiterStore implements RateLimiterStore {
  constructor(
    private readonly client: RedisScriptClient,
    private readonly prefix = "nss:rl:",
  ) {}

  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const reply = await this.client.eval(
      RATE_LIMIT_SCRIPT,
      [this.prefix + key],
      [wholeMs(windowMs)],
    );
    const [count, ttl] = Array.isArray(reply) ? reply.map(Number) : [];
    if (!Number.isFinite(count) || !Number.isFinite(ttl)) {
      throw new Error("RedisRateLimiterStore: unexpected reply from Redis.");
    }
    return {
      allowed: count! <= limit,
      remaining: Math.max(0, limit - count!),
      resetAt: Date.now() + ttl!,
    };
  }
}

/** Distributed lock: `SET NX PX` to acquire, compare-and-delete to release. */
export class RedisLockStore implements LockStore {
  constructor(
    private readonly client: RedisScriptClient,
    private readonly prefix = "nss:lock:",
  ) {}

  async acquire(key: string, token: string, ttlMs: number): Promise<boolean> {
    const reply = await this.client.eval(
      ACQUIRE_SCRIPT,
      [this.prefix + key],
      [token, wholeMs(ttlMs)],
    );
    return Number(reply) === 1;
  }

  async release(key: string, token: string): Promise<void> {
    await this.client.eval(RELEASE_SCRIPT, [this.prefix + key], [token]);
  }
}

import type { WebhookStore } from "./store";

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

export interface RedisWebhookStoreOptions {
  client: RedisScriptClient;
  /** Prefix of every key. Defaults to `"nss:webhooks"`. */
  prefix?: string;
}

// One key per event, holding "done" or "by:<token>". Redis deletes them by itself.
const CLAIM = `
local value = redis.call('GET', KEYS[1])
if value == 'done' then return 'done' end
if value then return 'processing' end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'claimed'`;

const COMPLETE = `
local value = redis.call('GET', KEYS[1])
if value and value ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], 'done', 'PX', ARGV[2])
return 1`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 1`;

const ms = (value: number) => String(Math.max(1, Math.ceil(value)));

export class RedisWebhookStore implements WebhookStore {
  private readonly client: RedisScriptClient;
  private readonly prefix: string;

  constructor(options: RedisWebhookStoreOptions) {
    this.client = options.client;
    this.prefix = options.prefix ?? "nss:webhooks";
  }

  private run(script: string, key: string, ...args: string[]): Promise<unknown> {
    return this.client.eval(script, [`${this.prefix}:${key}`], args);
  }

  async claim(key: string, token: string, leaseMs: number) {
    const result = await this.run(CLAIM, key, `by:${token}`, ms(leaseMs));
    if (result === "claimed" || result === "processing" || result === "done") return result;
    throw new Error("RedisWebhookStore: unexpected answer from Redis.");
  }

  async complete(key: string, token: string, retentionMs: number): Promise<boolean> {
    return Number(await this.run(COMPLETE, key, `by:${token}`, ms(retentionMs))) === 1;
  }

  async release(key: string, token: string): Promise<void> {
    await this.run(RELEASE, key, `by:${token}`);
  }
}

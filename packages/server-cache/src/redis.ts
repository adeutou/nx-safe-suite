import { defaultSerializer, type Serializer } from "./serializer";
import type { CacheEntry, CacheLock, CacheStore, TagSnapshot } from "./types";

/**
 * The three Redis commands needed, with `ioredis` call signatures. Pass an
 * `ioredis` client directly; wrap others with `fromNodeRedis` or `fromUpstash`.
 */
export interface RedisClient {
  get(key: string): Promise<string | null>;
  /** Called as `(key, value)`, `(…, "PX", ms)` or `(…, "PX", ms, "NX")`. */
  set(key: string, value: string, ...args: any[]): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}

/** Adapts a `redis` (node-redis v4+) client. */
export function fromNodeRedis(client: {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, options?: any): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
}): RedisClient {
  return {
    get: async (key) => (await client.get(key)) as string | null,
    set: (key, value, _px?: "PX", ms?: number, nx?: "NX") =>
      client.set(key, value, { ...(ms ? { PX: ms } : {}), ...(nx ? { NX: true } : {}) }),
    del: (...keys) => client.del(keys),
  };
}

/** Adapts an `@upstash/redis` client. */
export function fromUpstash(client: {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, options?: any): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}): RedisClient {
  return {
    get: async (key) => {
      // Upstash parses JSON replies by default; undo it.
      const value = await client.get(key);
      if (value === null || value === undefined) return null;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    set: (key, value, _px?: "PX", ms?: number, nx?: "NX") =>
      client.set(key, value, { ...(ms ? { px: ms } : {}), ...(nx ? { nx: true } : {}) }),
    del: (...keys) => client.del(...keys),
  };
}

export interface RedisStoreOptions {
  /** Prepended to every key. Use one per app or environment sharing a Redis. */
  prefix?: string;
  /** Defaults to JSON that preserves Date, BigInt, Map and Set. */
  serializer?: Serializer;
}

interface StoredEntry extends CacheEntry<unknown> {
  versions: TagSnapshot;
}

const VERSION_TTL_MS = 30 * 24 * 3600 * 1000;
/** Pseudo-tag carried by every entry; `clear()` invalidates it. */
const EVERYTHING = "*";

/**
 * Redis-backed cache store (L2).
 *
 * Each tag has a version, and an entry records the versions its tags had
 * *before* its value was computed. Invalidating a tag just changes its
 * version: matching entries stop being valid at once, including any that is
 * being computed right now on another server. An entry whose version is
 * missing is a miss, so losing a key can never bring back an old value.
 *
 * @example
 * import Redis from "ioredis";
 * const store = new RedisStore(new Redis(process.env.REDIS_URL));
 *
 * @example
 * import { Redis } from "@upstash/redis";
 * const store = new RedisStore(fromUpstash(Redis.fromEnv()));
 */
export class RedisStore implements CacheStore {
  readonly shared = true;
  private readonly prefix: string;
  private readonly serializer: Serializer;

  constructor(
    private readonly client: RedisClient,
    options: RedisStoreOptions = {},
  ) {
    this.prefix = options.prefix ?? "nss:cache:";
    this.serializer = options.serializer ?? defaultSerializer;
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const raw = await this.client.get(this.entryKey(key));
    if (!raw) return null;

    let stored: StoredEntry;
    try {
      stored = this.serializer.parse(raw) as StoredEntry;
    } catch {
      return null; // unreadable, e.g. written with another serializer
    }
    if (!stored?.versions || !Array.isArray(stored.tags)) return null;
    if (stored.expiresAt !== undefined && Date.now() > stored.expiresAt) return null;

    const valid = await Promise.all(
      [EVERYTHING, ...stored.tags].map(async (tag) => {
        const current = await this.client.get(this.versionKey(tag));
        return current !== null && current === stored.versions[tag];
      }),
    );
    if (valid.includes(false)) return null;

    return { value: stored.value as T, expiresAt: stored.expiresAt, tags: stored.tags };
  }

  /** Current version of each tag, creating the missing ones. */
  async snapshot(tags: string[]): Promise<TagSnapshot> {
    const versions = await Promise.all(
      [EVERYTHING, ...tags].map(async (tag) => {
        const key = this.versionKey(tag);
        let version = await this.client.get(key);
        if (version === null) {
          // NX: if another server creates it first, use that one.
          await this.client.set(key, crypto.randomUUID(), "PX", VERSION_TTL_MS, "NX");
          version = await this.client.get(key);
        }
        return [tag, version ?? ""] as const;
      }),
    );
    return Object.fromEntries(versions);
  }

  async set<T>(key: string, entry: CacheEntry<T>, snapshot?: TagSnapshot): Promise<void> {
    const versions = snapshot ?? (await this.snapshot(entry.tags));
    const payload = this.serializer.stringify({ ...entry, versions });

    if (entry.expiresAt === undefined) {
      await this.client.set(this.entryKey(key), payload);
      return;
    }
    const ttlMs = Math.ceil(entry.expiresAt - Date.now());
    if (ttlMs > 0) await this.client.set(this.entryKey(key), payload, "PX", ttlMs);
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.entryKey(key));
  }

  async deleteTag(tag: string): Promise<void> {
    await this.client.set(this.versionKey(tag), crypto.randomUUID(), "PX", VERSION_TTL_MS);
  }

  /** Invalidates every entry of this store; other keys in Redis are untouched. */
  async clear(): Promise<void> {
    await this.deleteTag(EVERYTHING);
  }

  private entryKey(key: string): string {
    return `${this.prefix}e:${key}`;
  }

  private versionKey(tag: string): string {
    return `${this.prefix}v:${tag}`;
  }
}

/** Lets a single server recompute a value; see `CreateCacheOptions.lock`. */
export class RedisLock implements CacheLock {
  constructor(
    private readonly client: RedisClient,
    private readonly prefix = "nss:cache:lock:",
  ) {}

  async acquire(key: string, token: string, ttlMs: number): Promise<boolean> {
    const reply = await this.client.set(this.prefix + key, token, "PX", Math.ceil(ttlMs), "NX");
    return reply === "OK";
  }

  async release(key: string, token: string): Promise<void> {
    // Not atomic, on purpose: at worst a lock taken over in between is freed
    // early, which only costs one extra call to the source.
    if ((await this.client.get(this.prefix + key)) === token) {
      await this.client.del(this.prefix + key);
    }
  }
}

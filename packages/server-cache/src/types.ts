// ---------------------------------------------------------------------------
// Cache entry
// ---------------------------------------------------------------------------

export interface CacheEntry<T> {
  value: T;
  /** Epoch ms when this entry expires. Undefined = never expires. */
  expiresAt: number | undefined;
  /** Tags associated with this entry for group invalidation. */
  tags: string[];
}

// ---------------------------------------------------------------------------
// Store interface — implemented by MemoryStore and RedisStore
// ---------------------------------------------------------------------------

/** Version of each tag at a given moment. Opaque to the cache. */
export type TagSnapshot = Record<string, string>;

/**
 * Pluggable storage backend interface.
 * Implement this to add a custom cache layer (DynamoDB, Cloudflare KV, etc.)
 */
export interface CacheStore {
  get<T>(key: string): Promise<CacheEntry<T> | null>;
  /** `snapshot` is what `snapshot()` returned before the value was computed. */
  set<T>(key: string, entry: CacheEntry<T>, snapshot?: TagSnapshot): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  /** Invalidate every entry carrying this tag. */
  deleteTag(tag: string): Promise<void>;
  /** Return all keys associated with a given tag. */
  keysByTag?(tag: string): Promise<string[]>;
  /** Associate keys with a tag, for stores that don't read `entry.tags` in `set`. */
  addTagKeys?(tag: string, keys: string[]): Promise<void>;
  /**
   * Capture tag versions before a value is computed, so that an entry made
   * obsolete in the meantime is never served.
   */
  snapshot?(tags: string[]): Promise<TagSnapshot>;
  /** True if several servers share this store (Redis), false/absent if local. */
  readonly shared?: boolean;
}

// ---------------------------------------------------------------------------
// Coordination between servers
// ---------------------------------------------------------------------------

export type InvalidationMessage = { origin: string } & (
  | { type: "tag" | "key"; value: string }
  | { type: "clear" }
);

export interface InvalidationBus {
  publish(message: InvalidationMessage): Promise<void>;
  /** `onReconnect` is called when messages may have been missed. */
  subscribe(
    onMessage: (message: InvalidationMessage) => void,
    onReconnect: () => void,
  ): Promise<() => Promise<unknown>>;
}

export interface CacheLock {
  acquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  release(key: string, token: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export interface CacheErrorContext {
  operation:
    | "get"
    | "set"
    | "snapshot"
    | "invalidate"
    | "publish"
    | "subscribe"
    | "lock"
    | "refresh";
  /** Index in `layers`, when a layer failed. */
  layer?: number;
}

export interface CacheMetrics {
  hits: number;
  /** Hits per layer, in the order of `layers`. */
  hitsByLayer: number[];
  /** Hits served while a background refresh was due. */
  staleHits: number;
  /** Calls not served from the cache. */
  misses: number;
  /** Misses that shared another caller's computation. */
  coalesced: number;
  /** hits / (hits + misses), or 0 before the first call. */
  hitRate: number;
  /** Failures of layers, lock or bus. */
  errors: number;
  namespaces: Record<string, { hits: number; misses: number }>;
}

// ---------------------------------------------------------------------------
// Options passed to createCache()
// ---------------------------------------------------------------------------

export type CacheLayer = CacheStore;

export interface CreateCacheOptions {
  /**
   * Storage layers in order of priority: first = fastest (L1 memory),
   * last = slowest (L2 Redis or L3 DB adapter).
   * At least one layer is required.
   */
  layers: [CacheLayer, ...CacheLayer[]];
  /** Default TTL in seconds. Undefined = entries never expire. */
  defaultTtl?: number;
  /**
   * Shortens each TTL by a random fraction, up to this one (0 to 1), so that
   * entries created together don't all expire together. Defaults to 0.
   */
  ttlJitter?: number;
  /**
   * Resolves the current tenant. Every key, tag and namespace is then
   * isolated per tenant. If it returns nothing, the call throws rather than
   * falling back to a shared cache.
   */
  tenant?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Propagates invalidations to the memory of other servers. */
  bus?: InvalidationBus;
  /**
   * Lets a single server compute a missing value while others wait for it.
   * Needs a shared layer. `ttl` (default 30 s) must exceed the slowest
   * computation; after `wait` (default 5 s) a server computes it anyway.
   */
  lock?: { provider: CacheLock; ttl?: number; wait?: number };
  /** Milliseconds after which a layer operation counts as failed (default 1000). */
  layerTimeout?: number;
  /**
   * After `failures` consecutive errors (default 5), reads and writes skip the
   * layer for `cooldown` seconds (default 30). Invalidations always try.
   */
  circuitBreaker?: { failures?: number; cooldown?: number };
  /**
   * Called when a layer, the bus, the lock or a background refresh fails. The
   * call itself continues without it. Defaults to `console.error`.
   */
  onError?: (error: unknown, context: CacheErrorContext) => void;
  /**
   * Called after a cache miss is resolved from the source function.
   * Useful for metrics/logging.
   */
  onMiss?: (key: string, durationMs: number) => void;
  /**
   * Called on every cache hit.
   */
  onHit?: (key: string, layer: number) => void;
}

// ---------------------------------------------------------------------------
// Options passed to the cached wrapper function
// ---------------------------------------------------------------------------

export interface WrapOptions<TArgs extends unknown[], TReturn = unknown> {
  /**
   * Separates this function's entries from others and lets them be
   * invalidated together. Required unless `key` is given. Functions sharing a
   * namespace also share its keys.
   */
  namespace?: string;
  /** Set to false for data common to all tenants. */
  tenant?: false;
  /**
   * Derive the cache key from the function arguments. Defaults to a
   * serialisation of all args. Without a `namespace`, it must be unique across
   * the whole cache.
   */
  key?: (...args: TArgs) => string;
  /**
   * Tags to associate with the cached value.
   * Accepts a static array or a function of the args.
   */
  tags?: string[] | ((...args: TArgs) => string[]);
  /**
   * TTL in seconds — overrides the global default. A function can choose it
   * from the result, e.g. `(user) => (user ? 300 : 10)`. The value is not
   * cached if the TTL is 0 or invalid.
   */
  ttl?: number | ((value: TReturn, ...args: TArgs) => number | undefined);
  /**
   * Revalidation interval in seconds (stale-while-revalidate).
   * When set, a stale entry is returned immediately while the source
   * is refreshed in the background.
   */
  revalidate?: number;
}

// ---------------------------------------------------------------------------
// The wrapped cached function shape
// ---------------------------------------------------------------------------

/**
 * Invalidations reject if a shared layer or the bus fails, since servers could
 * then keep serving old data. Local memory is invalidated in every case.
 */
export interface CacheInvalidation {
  /** Invalidate entries of any cached function by tag. */
  invalidateTag(...tags: string[]): Promise<void>;
  /** Invalidate every entry of a namespace. */
  invalidateNamespace(namespace: string): Promise<void>;
}

export interface CachedFunction<TArgs extends unknown[], TReturn> {
  (...args: TArgs): Promise<TReturn>;
  /** Invalidate the entry for these arguments. */
  invalidate(...args: TArgs): Promise<void>;
  /** Invalidate cached entries by tag. */
  invalidateTag(...tags: string[]): Promise<void>;
  /** Invalidate a specific key, as returned by the `key` option. */
  invalidateKey(key: string): Promise<void>;
  /** Clear the entire cache across all layers, for all functions and tenants. */
  clearAll(): Promise<void>;
}

export interface Cache extends CacheInvalidation {
  <TArgs extends unknown[], TReturn>(
    fn: (...args: TArgs) => TReturn | Promise<TReturn>,
    options: WrapOptions<TArgs, TReturn>,
  ): CachedFunction<TArgs, TReturn>;
  /** Invalidations for a given tenant, e.g. from a job or a webhook. */
  tenant(id: string): CacheInvalidation & {
    /** Invalidate everything belonging to this tenant. */
    clear(): Promise<void>;
  };
  /** Clear all functions and tenants. */
  clear(): Promise<void>;
  /** Counters of this process since it started or since `resetMetrics()`. */
  metrics(): CacheMetrics;
  resetMetrics(): void;
  /** Stop listening to the bus. */
  close(): Promise<void>;
}

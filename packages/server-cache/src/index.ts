/**
 * @nx-safe-suite/server-cache
 * Multi-tier (memory → Redis → source) server-side cache for Next.js
 * with TTL, tag-based invalidation, stale-while-revalidate, and
 * cache stampede protection.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createCache } from "./cache";
export { MemoryStore } from "./memory";
export { RedisStore, RedisLock, fromNodeRedis, fromUpstash } from "./redis";
export { RedisInvalidationBus, ioredisPubSub, nodeRedisPubSub } from "./bus";
export { defaultSerializer } from "./serializer";
export { StampedeGuard } from "./stampede";

export type {
  Cache,
  CacheStore,
  CacheInvalidation,
  CacheErrorContext,
  CacheLock,
  CacheMetrics,
  InvalidationBus,
  InvalidationMessage,
  TagSnapshot,
  CacheEntry,
  CacheLayer,
  CachedFunction,
  CreateCacheOptions,
  WrapOptions,
} from "./types";

export type { MemoryStoreOptions } from "./memory";
export type { RedisClient, RedisStoreOptions } from "./redis";
export type { RedisPubSub } from "./bus";
export type { Serializer } from "./serializer";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

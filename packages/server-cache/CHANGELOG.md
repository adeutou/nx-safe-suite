# @nx-safe-suite/server-cache

## 0.3.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- e6ea862: Multi-tenant cache, consistent invalidation across servers, and tolerance to Redis failures.

  **Added**

  - `tenant` isolates keys, tags and namespaces; `cache.tenant(id)` invalidates a given tenant.
  - `namespace`, `cache.invalidateNamespace()`, `cache.invalidateTag()`, `cache.clear()` and `fn.invalidate(...args)`.
  - `RedisInvalidationBus` and `MemoryStore({ maxTtl })` keep the memory of several servers consistent.
  - `RedisLock`: a single server computes a missing value.
  - `ttl` can depend on the result; `ttlJitter` spreads expirations.
  - `layerTimeout`, `circuitBreaker` and `onError`: when a layer fails, calls fall back to the next one.
  - `cache.metrics()`.
  - `fromUpstash` and `fromNodeRedis` adapters.

  **Fixed**

  - Functions without a `key` shared entries when called with the same arguments, and could return each other's data.
  - `clearAll()` ran `FLUSHDB`, erasing the whole Redis database.
  - A failed background refresh caused an unhandled rejection.
  - A value computed before an invalidation could be stored after it.
  - Dates became strings when read from Redis; Date, BigInt, Map and Set are now preserved.
  - Default keys confused some arguments, such as `undefined` and `null`.
  - Tag indexes grew without limit in Redis; tags now use versions.
  - `@upstash/redis` clients did not work.

  **Changed**

  - `namespace` or `key` is required; omitting both throws when the function is defined.
  - Upstash clients must be wrapped with `fromUpstash`.
  - Redis keys have a prefix and a new format, so the Redis cache starts empty after upgrading. Old entries without a TTL, and old `__nss_tag:*` sets, have to be deleted by hand.
  - Layer errors no longer reject reads. Invalidations still reject.
  - `onMiss` is called once per computation, not once per waiting caller.
  - `RedisClient` only needs `get`, `set` and `del`. `keysByTag` and `addTagKeys` are optional in `CacheStore`, and `RedisStore` no longer has them.

## 0.1.0

### Minor Changes

- 91dc4df: Initial implementation: multi-tier cache (MemoryStore L1, RedisStore L2, pluggable interface), TTL expiry, tag-based invalidation, stale-while-revalidate, and stampede protection via Promise deduplication. 22 unit tests.

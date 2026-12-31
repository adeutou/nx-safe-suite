# @nx-safe-suite/server-cache

> Multi-tier (memory → Redis → source) server-side cache for Next.js, with tenants, namespaces, tags, stampede protection, Redis failure handling and metrics.

[![npm version](https://img.shields.io/npm/v/@nx-safe-suite/server-cache)](https://www.npmjs.com/package/@nx-safe-suite/server-cache)
[![license](https://img.shields.io/npm/l/@nx-safe-suite/server-cache)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Quick start](#quick-start)
- [Invalidation](#invalidation)
- [Tenants](#tenants)
- [Several servers](#several-servers)
- [Stampede protection](#stampede-protection)
- [When Redis fails](#when-redis-fails)
- [Metrics](#metrics)
- [Options](#options)

## Installation

```bash
pnpm add @nx-safe-suite/server-cache
```

## Quick start

```ts
// lib/cache.ts
import Redis from "ioredis";
import { createCache, MemoryStore, RedisStore } from "@nx-safe-suite/server-cache";

const redis = new Redis(process.env.REDIS_URL!);

export const cache = createCache({
  layers: [new MemoryStore({ maxSize: 500, maxTtl: 30 }), new RedisStore(redis)],
  defaultTtl: 3600, // seconds
});

export const getUser = cache((id: string) => db.user.findUnique({ where: { id } }), {
  namespace: "users",
  tags: (id) => [`user:${id}`],
  ttl: (user) => (user ? 300 : 10), // or a number
});

await getUser("42");
```

Each function needs a `namespace`, or a `key` function whose keys are unique across the cache. Otherwise two functions called with the same arguments would read each other's data.

Treat cached values as read-only: memory hits return the same object to every caller.

### Redis clients

| Client           | Usage                                          |
| ---------------- | ---------------------------------------------- |
| `ioredis`        | `new RedisStore(redis)`                        |
| `redis`          | `new RedisStore(fromNodeRedis(client))`        |
| `@upstash/redis` | `new RedisStore(fromUpstash(Redis.fromEnv()))` |

Date, BigInt, Map and Set survive Redis. Class instances don't; pass a `serializer` for those. If several apps or environments share a Redis, give each store its own `prefix`.

## Invalidation

```ts
await getUser.invalidate("42"); // these arguments
await cache.invalidateTag("user:42"); // every function using this tag
await cache.invalidateNamespace("users"); // every entry of a namespace
await cache.clear(); // everything in this cache, and nothing else in Redis
```

A promise that rejects means Redis or the bus could not be reached: other servers may still serve the old value until it expires. Retry, or let the error surface.

## Tenants

```ts
const cache = createCache({
  layers,
  tenant: async () => (await getSession())?.organizationId,
});

const getInvoices = cache(loadInvoices, { namespace: "invoices" });
const getCountries = cache(loadCountries, { namespace: "countries", tenant: false }); // common data
```

Keys, tags and namespaces are isolated per tenant, and invalidations only affect the current one. If no tenant is found the call throws, so data never falls into a shared entry. The cached function must load data for that same tenant.

From a job or a webhook, name the tenant:

```ts
await cache.tenant("acme").invalidateTag("invoices");
await cache.tenant("acme").clear();
```

`cache.clear()` and `clearAll()` affect all tenants.

## Several servers

Invalidating Redis takes effect at once for all servers, and discards values still being computed from older data. Each server also has its own **memory**, which needs one or both of:

- `maxTtl` on `MemoryStore`: the longest time a server can serve an outdated value.
- A bus that tells other servers what to drop. It needs a dedicated connection, and isn't available with Upstash's HTTP client.

```ts
import { RedisInvalidationBus, ioredisPubSub } from "@nx-safe-suite/server-cache";

createCache({
  layers: [new MemoryStore({ maxTtl: 60 }), new RedisStore(redis)],
  bus: new RedisInvalidationBus(ioredisPubSub(redis, redis.duplicate())),
});
```

Pub/sub doesn't guarantee delivery. Memory is cleared after a reconnection, but keep `maxTtl` as a safety net.

Prefer tags over `invalidate()` and `invalidateKey()` for data that changes often: only tags and namespaces discard a value being computed by another server without relying on the bus.

## Stampede protection

- Within a server, concurrent calls for the same key share one computation.
- Across servers, add a lock. Others wait for the value, then compute it themselves after `wait` seconds.
- `ttlJitter: 0.1` shortens each TTL by up to 10% at random, so entries don't all expire together.
- `revalidate: 60` serves the current value during its last 60 seconds while refreshing it in the background.

```ts
createCache({ layers, ttlJitter: 0.1, lock: { provider: new RedisLock(redis), ttl: 30, wait: 5 } });
```

`ttl` is how long a lock can be held, in seconds. It must exceed your slowest computation.

## When Redis fails

Reads and writes carry on without the failing layer, down to the source. An operation fails after `layerTimeout` (1000 ms). After 5 consecutive failures the layer is skipped for 30 seconds (`circuitBreaker`), so an outage doesn't slow every request. Your source then receives the traffic Redis was absorbing.

Failures go to `onError(error, { operation, layer })`, or `console.error` by default. Errors from your own function are never swallowed, except in a background refresh, where they are reported and the current value is kept.

## Metrics

```ts
cache.metrics();
// { hits: 90, hitsByLayer: [80, 10], staleHits: 2, misses: 10, coalesced: 3, hitRate: 0.9,
//   errors: 0, namespaces: { users: { hits: 90, misses: 10 } } }
```

Counters are per process. `coalesced` counts the misses that shared another call's computation. For events, use `onHit(key, layer)` and `onMiss(key, durationMs)`; keys may contain tenant ids and arguments.

## Options

Durations are in seconds, except `layerTimeout`.

### `createCache(options)`

| Option            | Default                         | Description                                                       |
| ----------------- | ------------------------------- | ----------------------------------------------------------------- |
| `layers`          | required                        | Stores, fastest first                                             |
| `defaultTtl`      | none                            | TTL of entries that do not set one. Without it, they never expire |
| `ttlJitter`       | `0`                             | Random reduction of each TTL, from 0 to 1                         |
| `tenant`          | none                            | Resolves the current tenant                                       |
| `bus`             | none                            | Tells other servers what to drop from memory                      |
| `lock`            | none                            | `{ provider, ttl = 30, wait = 5 }`                                |
| `layerTimeout`    | `1000` ms                       | Time after which a layer operation counts as failed               |
| `circuitBreaker`  | `{ failures: 5, cooldown: 30 }` | When to skip a failing layer, and for how long                    |
| `onError`         | `console.error`                 | Failures of layers, bus, lock and background refreshes            |
| `onHit`, `onMiss` | none                            | Called for each hit or miss                                       |

### `cache(fn, options)`

| Option       | Description                                                                       |
| ------------ | --------------------------------------------------------------------------------- |
| `namespace`  | Separates this function's entries from the others. Required unless `key` is given |
| `key`        | Builds the key from the arguments. All of them are used by default                |
| `tags`       | An array, or a function of the arguments                                          |
| `ttl`        | Seconds, or a function of the result. `0` means do not cache                      |
| `revalidate` | Refreshes in the background during the last N seconds of the TTL                  |
| `tenant`     | `false` for data common to all tenants                                            |

### Stores

| Store                                            | Options                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| `new MemoryStore({ maxSize, maxTtl })`           | `maxSize` is 500 entries by default; the least recently used are dropped |
| `new RedisStore(client, { prefix, serializer })` | See [Redis clients](#redis-clients)                                      |

For another backend, implement the `CacheStore` interface. Call `cache.close()` on shutdown if you use a bus.

## License

MIT

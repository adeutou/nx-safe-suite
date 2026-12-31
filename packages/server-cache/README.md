# @nx-safe-suite/server-cache

> Multi-tier (memory → Redis → source) server-side cache for Next.js, with tenants, namespaces, tags, stampede protection, Redis failure handling and metrics.

Part of the [next-safe-suite](../../README.md) monorepo.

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

## License

MIT

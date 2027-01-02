import { createCache, MemoryStore, RedisStore } from "@nx-safe-suite/server-cache";
import { redis } from "./redis";
import { getUser } from "./session";
import { singleton } from "./singleton";

/** Entries are separate for each organization. Without one, reading throws. */
export const cache = singleton("cache", () =>
  createCache({
    layers: redis
      ? [new MemoryStore({ maxTtl: 5 }), new RedisStore(redis, { prefix: "example" })]
      : [new MemoryStore()],
    defaultTtl: 300,
    tenant: async () => (await getUser())?.organizationId,
  }),
);

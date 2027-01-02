// Runs on the Redis server of REDIS_URL, under random keys.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createCache,
  fromNodeRedis,
  ioredisPubSub,
  MemoryStore,
  nodeRedisPubSub,
  RedisInvalidationBus,
  RedisLock,
  RedisStore,
} from "../../src/index";

const { REDIS_URL } = process.env;
if (!REDIS_URL) throw new Error("REDIS_URL is required.");
// The default protocol of node-redis needs Redis 6.
const RESP = process.env.REDIS_RESP === "2" ? 2 : 3;

const run = `nss_test_${randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const io = new Redis(REDIS_URL);
const ioSubscribers = [io.duplicate(), io.duplicate()];
const node = createClient({ url: REDIS_URL, RESP });
const nodeSubscribers = [node.duplicate(), node.duplicate()];

beforeAll(async () => {
  await Promise.all([node, ...nodeSubscribers].map((client) => client.connect()));
});

afterAll(async () => {
  const keys = await io.keys(`${run}*`);
  if (keys.length > 0) await io.del(...keys);
  for (const client of [io, ...ioSubscribers]) client.disconnect();
  for (const client of [node, ...nodeSubscribers]) client.destroy();
});

describe.each([
  ["ioredis", io, (i: number) => ioredisPubSub(io, ioSubscribers[i]!)],
  ["node-redis", fromNodeRedis(node), (i: number) => nodeRedisPubSub(node, nodeSubscribers[i]!)],
] as const)("%s", (name, client, pubSub) => {
  const prefix = `${run}:${name}:`;

  /** One app server with its own memory. */
  function server(index: number) {
    const memory = new MemoryStore();
    const cache = createCache({
      layers: [memory, new RedisStore(client, { prefix })],
      bus: new RedisInvalidationBus(pubSub(index), `${prefix}bus`),
    });
    return { cache, memory };
  }

  it("keeps types, sets an expiry and invalidates by tag", async () => {
    const store = new RedisStore(client, { prefix: `${prefix}store:` });
    const value = { at: new Date(5), big: 12n, set: new Set([1]) };
    await store.set("a", { value, expiresAt: Date.now() + 60_000, tags: ["t"] });
    await store.set("b", { value: 2, expiresAt: undefined, tags: [] });
    expect((await store.get("a"))?.value).toEqual(value);
    expect(await io.pttl(`${prefix}store:e:a`)).toBeGreaterThan(0);
    await store.deleteTag("t");
    expect(await store.get("a")).toBeNull();
    expect((await store.get("b"))?.value).toBe(2);
    await store.clear();
    expect(await store.get("b")).toBeNull();
  });

  it("drops invalidated entries from the memory of other servers", async () => {
    const [a, b] = [server(0), server(1)];
    let db = "old";
    const define = (s: typeof a) => s.cache(async () => db, { namespace: "x", tags: ["t"] });
    const [getA, getB] = [define(a), define(b)];
    await getA();
    await getB();
    await sleep(200); // Subscriptions are made in the background.
    db = "new";
    await getA.invalidateTag("t");
    await vi.waitFor(() => expect(b.memory.size).toBe(0), 5000);
    expect(await getB()).toBe("new");
    await Promise.all([a.cache.close(), b.cache.close()]);
  });

  it("gives a lock to one server, which alone releases it", async () => {
    const lock = new RedisLock(client, `${prefix}lock:`);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => lock.acquire("k", `t${i}`, 60_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    await lock.release("k", "intruder");
    expect(await lock.acquire("k", "next", 60_000)).toBe(false);
    await lock.release("k", `t${results.indexOf(true)}`);
    expect(await lock.acquire("k", "next", 60_000)).toBe(true);
  });
});

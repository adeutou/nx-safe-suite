import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis as Upstash } from "@upstash/redis";
import RedisMock from "ioredis-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisInvalidationBus, ioredisPubSub } from "../src/bus";
import { createCache } from "../src/cache";
import { MemoryStore } from "../src/memory";
import { RedisLock, RedisStore, fromNodeRedis, fromUpstash } from "../src/redis";
import { defaultSerializer } from "../src/serializer";
import type { CreateCacheOptions } from "../src/types";

// ioredis-mock instances share their data, like servers sharing one Redis.
const connect = () => new RedisMock();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const entry = (value: unknown, tags: string[] = []) => ({ value, expiresAt: undefined, tags });

beforeEach(async () => {
  await connect().flushall();
});

/** One app server with its own memory. */
function server(options: Partial<CreateCacheOptions> = {}, bus = true) {
  const memory = new MemoryStore();
  const cache = createCache({
    layers: [memory, new RedisStore(connect())],
    ...(bus ? { bus: new RedisInvalidationBus(ioredisPubSub(connect(), connect())) } : {}),
    ...options,
  });
  return { cache, memory };
}

describe("serializer", () => {
  it("preserves types and look-alike user data", () => {
    const value = {
      date: new Date(5),
      invalid: new Date(NaN),
      big: 12n,
      map: new Map<unknown, unknown>([["a", new Date(1)]]),
      set: new Set([1, 2n]),
      nested: [{ d: new Date(2) }],
      fake: { $nss: "Date", v: 0 },
      fakeNested: { $nss: "Object", v: [["x", { $nss: "BigInt", v: "1" }]] },
    };
    expect(defaultSerializer.parse(defaultSerializer.stringify(value))).toEqual(value);
  });
});

describe("RedisStore", () => {
  it("returns the same types as memory", async () => {
    const { cache, memory } = server();
    const get = cache(async () => ({ at: new Date(5), none: null }), { namespace: "x" });
    const first = await get();
    await memory.clear();
    expect(await get()).toEqual(first);
    expect(cache.metrics().hitsByLayer).toEqual([0, 1]);
  });

  it("invalidates by tag, sets an expiry, and clears only its own keys", async () => {
    const client = connect();
    await client.set("session:1", "keep me");
    const store = new RedisStore(client);
    const other = new RedisStore(client, { prefix: "other:" });
    await store.set("a", { ...entry(1, ["t"]), expiresAt: Date.now() + 5000 });
    await store.set("b", entry(2));
    await other.set("b", entry(3));
    expect(await client.pttl("nss:cache:e:a")).toBeGreaterThan(0);

    await store.deleteTag("t");
    expect(await store.get("a")).toBeNull();
    expect((await store.get("b"))?.value).toBe(2);
    await store.clear();
    expect(await store.get("b")).toBeNull();
    expect((await other.get("b"))?.value).toBe(3);
    expect(await client.get("session:1")).toBe("keep me");
  });

  it("treats a lost tag version or unreadable data as a miss", async () => {
    const client = connect();
    const store = new RedisStore(client);
    await store.set("a", entry(1, ["t"]));
    await client.del("nss:cache:v:t");
    expect(await store.get("a")).toBeNull();
    await store.set("b", entry(1, ["t"])); // recreates the version
    expect(await store.get("a")).toBeNull();
    await client.set("nss:cache:e:c", "{broken");
    expect(await store.get("c")).toBeNull();
  });
});

describe("several servers", () => {
  it("drops invalidated entries from other servers' memory", async () => {
    const [a, b] = [server(), server()];
    let db = "old";
    const define = (s: typeof a) => s.cache(async () => db, { namespace: "x", tags: ["t"] });
    const [getA, getB] = [define(a), define(b)];
    await getA();
    await getB();
    expect(b.memory.size).toBe(1);
    db = "new";
    await getA.invalidateTag("t");
    await vi.waitFor(() => expect(b.memory.size).toBe(0));
    expect(await getB()).toBe("new");
    await Promise.all([a.cache.close(), b.cache.close()]);
  });

  it("never stores in Redis a value computed before another server's invalidation", async () => {
    const [a, b] = [server({}, false), server({}, false)]; // not even a bus
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slow = a.cache(async () => (await gate, "old"), { namespace: "x", tags: ["t"] });
    const fresh = b.cache(async () => "new", { namespace: "x", tags: ["t"] });
    const pending = slow();
    await sleep(20);
    await fresh.invalidateTag("t");
    open();
    expect(await pending).toBe("old");
    expect(await fresh()).toBe("new");
  });

  it("clears memory after a reconnection", async () => {
    const subscriber = connect();
    const { cache, memory } = server({
      bus: new RedisInvalidationBus(ioredisPubSub(connect(), subscriber)),
    });
    await cache(async () => 1, { namespace: "x" })();
    expect(memory.size).toBe(1);
    subscriber.emit("ready");
    await vi.waitFor(() => expect(memory.size).toBe(0));
    await cache.close();
  });

  it("computes a missing value on a single server with a lock", async () => {
    const source = vi.fn(async (id: string) => (await sleep(60), `v-${id}`));
    const servers = Array.from({ length: 4 }, () =>
      server({ lock: { provider: new RedisLock(connect()) } }, false),
    );
    const gets = servers.map((s) => s.cache(source, { namespace: "x" }));
    const results = await Promise.all(gets.flatMap((get) => [get("1"), get("1")]));
    expect(new Set(results)).toEqual(new Set(["v-1"]));
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("does not depend on the lock: held too long, or unavailable", async () => {
    const stuck = new RedisLock(connect());
    const { cache } = server({ lock: { provider: stuck, wait: 0.1 } }, false);
    const get = cache(async () => "v", { key: () => "k" });
    await stuck.acquire("k", "crashed-server", 60_000);
    expect(await get()).toBe("v");

    const provider = { acquire: () => Promise.reject(new Error("down")), release: async () => {} };
    const other = server({ lock: { provider }, onError: () => {} }, false);
    expect(await other.cache(async () => "v", { namespace: "y" })()).toBe("v");
  });

  it("a miss never receives the result of a refresh skipped by the lock", async () => {
    const provider = { acquire: async () => (await sleep(30), false), release: async () => {} };
    const { cache } = server({ lock: { provider, wait: 0.05 } }, false);
    const get = cache(async () => "v", { namespace: "x", ttl: 0.12, revalidate: 1 });
    expect(await get()).toBe("v");
    await sleep(100);
    const results = [];
    for (let i = 0; i < 10; i++) results.push(await get(), await sleep(5));
    expect(results.filter((_, i) => i % 2 === 0)).toEqual(Array(10).fill("v"));
  });

  it("only the owner releases a lock", async () => {
    const lock = new RedisLock(connect());
    expect(await lock.acquire("k", "a", 1000)).toBe(true);
    await lock.release("k", "b");
    expect(await lock.acquire("k", "c", 1000)).toBe(false);
    await lock.release("k", "a");
    expect(await lock.acquire("k", "c", 1000)).toBe(true);
  });
});

describe("other clients", () => {
  it("works with the real @upstash/redis client", async () => {
    const backend = connect();
    // Redis ignores the case of options; ioredis-mock doesn't.
    const toArg = (arg: unknown) =>
      arg === "px" || arg === "nx" ? arg.toUpperCase() : String(arg);
    const http = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const [command, ...args] = JSON.parse(body) as string[];
      const result = await (backend as any)[command!.toLowerCase()](...args.map(toArg));
      res.setHeader("content-type", "application/json").end(JSON.stringify({ result }));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    try {
      const { port } = http.address() as AddressInfo;
      const client = fromUpstash(
        new Upstash({
          url: `http://127.0.0.1:${port}`,
          token: "t",
          responseEncoding: false,
          enableAutoPipelining: false,
          enableTelemetry: false,
        }),
      );
      const store = new RedisStore(client);
      await store.set("k", { ...entry({ at: new Date(5) }, ["t"]), expiresAt: Date.now() + 5000 });
      expect((await store.get("k"))?.value).toEqual({ at: new Date(5) });
      expect(await backend.pttl("nss:cache:e:k")).toBeGreaterThan(0);
      await store.deleteTag("t");
      expect(await store.get("k")).toBeNull();
      const lock = new RedisLock(client);
      expect(await lock.acquire("l", "a", 1000)).toBe(true);
      expect(await lock.acquire("l", "b", 1000)).toBe(false);
    } finally {
      http.close();
    }
  });

  it("uses node-redis' options object", async () => {
    const client = { get: vi.fn(), set: vi.fn(async () => "OK"), del: vi.fn() };
    await fromNodeRedis(client).set("k", "v", "PX", 5, "NX");
    expect(client.set).toHaveBeenCalledWith("k", "v", { PX: 5, NX: true });
    await fromNodeRedis(client).del("k");
    expect(client.del).toHaveBeenCalledWith(["k"]);
  });
});

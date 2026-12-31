import RedisMock from "ioredis-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisLockStore, RedisRateLimiterStore, fromIoredis, fromNodeRedis } from "../src/redis";

// ioredis-mock runs the real Lua scripts. Instances share the same data, like
// several app servers connected to one Redis.
const connect = () => new RedisMock();

beforeEach(async () => {
  await connect().flushall();
});

describe("RedisRateLimiterStore", () => {
  it("never exceeds the limit under concurrent requests from several instances", async () => {
    const stores = [connect(), connect(), connect()].map(
      (c) => new RedisRateLimiterStore(fromIoredis(c)),
    );
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => stores[i % 3]!.check("ip", 10, 60_000)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it("reports remaining and reset, and starts afresh after the window", async () => {
    const store = new RedisRateLimiterStore(fromIoredis(connect()));
    const first = await store.check("ip", 1, 100);
    expect(first).toMatchObject({ allowed: true, remaining: 0 });
    expect(first.resetAt).toBeGreaterThan(Date.now());
    expect((await store.check("ip", 1, 100)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect((await store.check("ip", 1, 100)).allowed).toBe(true);
  });

  it("restores the expiry of a counter that lost it", async () => {
    const client = connect();
    await client.set("nss:rl:ip", "5");
    await new RedisRateLimiterStore(fromIoredis(client)).check("ip", 10, 60_000);
    expect(await client.pttl("nss:rl:ip")).toBeGreaterThan(0);
  });

  it("throws on an unexpected reply instead of allowing the request", async () => {
    const store = new RedisRateLimiterStore({ eval: async () => null });
    await expect(store.check("ip", 1, 1000)).rejects.toThrow("unexpected reply");
  });
});

describe("RedisLockStore", () => {
  it("grants the lock to a single contender", async () => {
    const stores = [connect(), connect()].map((c) => new RedisLockStore(fromIoredis(c)));
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => stores[i % 2]!.acquire("k", `t${i}`, 60_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("only lets the owner release, and expires", async () => {
    const store = new RedisLockStore(fromIoredis(connect()));
    expect(await store.acquire("k", "owner", 100)).toBe(true);
    await store.release("k", "intruder");
    expect(await store.acquire("k", "next", 100)).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect(await store.acquire("k", "next", 60_000)).toBe(true);
    await store.release("k", "next");
    expect(await store.acquire("k", "again", 60_000)).toBe(true);
  });
});

it("fromNodeRedis() uses node-redis' call signature", async () => {
  const client = { eval: vi.fn(async () => [1, 1000]) };
  await new RedisRateLimiterStore(fromNodeRedis(client)).check("ip", 1, 1000);
  expect(client.eval).toHaveBeenCalledWith(expect.any(String), {
    keys: ["nss:rl:ip"],
    arguments: ["1000"],
  });
});

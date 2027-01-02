// Runs on the Redis server of REDIS_URL, under random keys.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromIoredis, fromNodeRedis, RedisLockStore, RedisRateLimiterStore } from "../../src/redis";

const { REDIS_URL } = process.env;
if (!REDIS_URL) throw new Error("REDIS_URL is required.");
// The default protocol of node-redis needs Redis 6.
const RESP = process.env.REDIS_RESP === "2" ? 2 : 3;

const run = `nss_test_${randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ioredis = [new Redis(REDIS_URL), new Redis(REDIS_URL)];
const nodeRedis = [createClient({ url: REDIS_URL, RESP }), createClient({ url: REDIS_URL, RESP })];

beforeAll(async () => {
  await Promise.all(nodeRedis.map((client) => client.connect()));
});

afterAll(async () => {
  const keys = await ioredis[0]!.keys(`${run}*`);
  if (keys.length > 0) await ioredis[0]!.del(...keys);
  await Promise.all([
    ...ioredis.map((client) => client.quit()),
    ...nodeRedis.map((client) => client.close()),
  ]);
});

describe.each([
  ["ioredis", () => ioredis.map((client) => fromIoredis(client))],
  ["node-redis", () => nodeRedis.map((client) => fromNodeRedis(client))],
])("%s", (name, clients) => {
  const prefix = `${run}:${name}:`;

  it("never exceeds the limit under concurrent requests from several instances", async () => {
    const stores = clients().map((client) => new RedisRateLimiterStore(client, prefix));
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => stores[i % 2]!.check("a", 10, 60_000)),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(10);
    const { resetAt } = results[0]!;
    expect(resetAt).toBeGreaterThan(Date.now());
    expect(resetAt).toBeLessThan(Date.now() + 70_000);
  });

  it("starts afresh after the window", async () => {
    const store = new RedisRateLimiterStore(clients()[0]!, prefix);
    expect((await store.check("b", 1, 500)).allowed).toBe(true);
    expect((await store.check("b", 1, 500)).allowed).toBe(false);
    await sleep(700);
    expect((await store.check("b", 1, 500)).allowed).toBe(true);
  });

  it("restores the expiry of a counter that lost it", async () => {
    await ioredis[0]!.set(`${prefix}c`, "5");
    await new RedisRateLimiterStore(clients()[0]!, prefix).check("c", 10, 60_000);
    expect(await ioredis[0]!.pttl(`${prefix}c`)).toBeGreaterThan(0);
  });

  it("grants a lock to one contender, which only its owner releases, until it expires", async () => {
    const stores = clients().map((client) => new RedisLockStore(client, `${prefix}lock:`));
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => stores[i % 2]!.acquire("k", `t${i}`, 60_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const owner = `t${results.indexOf(true)}`;
    await stores[0]!.release("k", "intruder");
    expect(await stores[0]!.acquire("k", "next", 500)).toBe(false);
    await stores[0]!.release("k", owner);
    expect(await stores[1]!.acquire("k", "next", 500)).toBe(true);
    await sleep(700);
    expect(await stores[0]!.acquire("k", "last", 500)).toBe(true);
  });
});

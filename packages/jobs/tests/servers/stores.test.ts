// Runs the same tests as the emulators on the servers of REDIS_URL and DATABASE_URL.
// Keys and tables have a random name: nothing else on the servers is touched.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createJobs,
  defineJob,
  fromIoredis,
  fromNodeRedis,
  PostgresJobStore,
  RedisJobStore,
} from "../../src/index";
import { describeStore } from "../store-contract";

const { REDIS_URL, DATABASE_URL } = process.env;
if (!REDIS_URL || !DATABASE_URL) throw new Error("REDIS_URL and DATABASE_URL are required.");
// The default protocol of node-redis needs Redis 6.
const RESP = process.env.REDIS_RESP === "2" ? 2 : 3;

const run = `nss_test_${randomUUID().slice(0, 8)}`;
const ioredis = new Redis(REDIS_URL);
const nodeRedis = createClient({ url: REDIS_URL, RESP });
const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
let count = 0;

beforeAll(async () => {
  await nodeRedis.connect();
  await pool.query(`CREATE SCHEMA ${run}`);
});

afterAll(async () => {
  const keys = await ioredis.keys(`*${run}*`);
  if (keys.length > 0) await ioredis.del(...keys);
  await pool.query(`DROP SCHEMA ${run} CASCADE`);
  await Promise.all([ioredis.quit(), nodeRedis.close(), pool.end()]);
});

describeStore("RedisJobStore with ioredis", async () => {
  return new RedisJobStore({ client: fromIoredis(ioredis), prefix: `${run}:${++count}` });
});

describeStore("RedisJobStore with node-redis", async () => {
  return new RedisJobStore({ client: fromNodeRedis(nodeRedis), prefix: `${run}:${++count}` });
});

describeStore("PostgresJobStore with pg", async () => {
  const store = new PostgresJobStore({ client: pool, table: `${run}.t${++count}` });
  // Several servers may start at once.
  await Promise.all([store.migrate(), store.migrate(), store.migrate()]);
  return store;
});

describe("workers on real connections", () => {
  const stores = {
    redis: () => new RedisJobStore({ client: fromIoredis(ioredis), prefix: `${run}:${++count}` }),
    postgres: () => new PostgresJobStore({ client: pool, table: `${run}.t${++count}` }),
  };

  it.each(["redis", "postgres"] as const)("run each job once (%s)", async (kind) => {
    const store = stores[kind]();
    if (store instanceof PostgresJobStore) await store.migrate();
    const seen: number[] = [];
    const job = defineJob<number>({ name: "n", handler: (n) => void seen.push(n) });
    const workers = Array.from({ length: 4 }, () => createJobs({ store, jobs: [job] }));
    await Promise.all(Array.from({ length: 200 }, (_, n) => workers[n % 4]!.enqueue(job, n)));
    await Promise.all(workers.map((worker) => worker.drain({ concurrency: 5 })));
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, n) => n));
  });

  it("adds jobs in the transaction of the caller", async () => {
    const store = stores.postgres() as PostgresJobStore;
    await store.migrate();
    const job = defineJob<number>({ name: "n", handler: () => {} });
    const jobs = createJobs({ store, jobs: [job] });
    const client = await pool.connect();
    try {
      for (const [n, end] of [
        [1, "ROLLBACK"],
        [2, "COMMIT"],
      ] as const) {
        await client.query("BEGIN");
        await jobs.enqueue(job, n, { tx: client });
        expect(await jobs.count()).toMatchObject({ queued: 0 });
        await client.query(end);
      }
    } finally {
      client.release();
    }
    expect(await jobs.list({ state: "queued" })).toMatchObject([{ payload: 2 }]);
  });
});

// Runs the same tests as the emulators on the servers of REDIS_URL and DATABASE_URL.
// Keys and tables have a random name: nothing else on the servers is touched.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll } from "vitest";
import {
  fromIoredis,
  fromNodeRedis,
  PostgresWebhookStore,
  RedisWebhookStore,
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

describeStore("RedisWebhookStore with ioredis", async () => {
  return new RedisWebhookStore({ client: fromIoredis(ioredis), prefix: `${run}:${++count}` });
});

describeStore("RedisWebhookStore with node-redis", async () => {
  return new RedisWebhookStore({ client: fromNodeRedis(nodeRedis), prefix: `${run}:${++count}` });
});

describeStore("PostgresWebhookStore with pg", async () => {
  const store = new PostgresWebhookStore({ client: pool, table: `${run}.t${++count}` });
  // Several servers may start at once.
  await Promise.all([store.migrate(), store.migrate(), store.migrate()]);
  return store;
});

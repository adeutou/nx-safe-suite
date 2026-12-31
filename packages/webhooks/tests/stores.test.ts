import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fromIoredis,
  fromNodeRedis,
  fromPrisma,
  MemoryWebhookStore,
  PostgresWebhookStore,
  postgresSchema,
  RedisWebhookStore,
} from "../src/index";
import { createRedisMock } from "./redis-mock";
import { describeStore, sleep } from "./store-contract";

let db: PGlite;
beforeAll(async () => {
  db = await PGlite.create();
}, 60_000);
afterAll(() => db.close());

describeStore("MemoryWebhookStore", async () => new MemoryWebhookStore());

describeStore("RedisWebhookStore", async () => {
  return new RedisWebhookStore({ client: fromIoredis(await createRedisMock()) });
});

describeStore("PostgresWebhookStore", async () => {
  await db.exec("DROP TABLE IF EXISTS nss_webhooks");
  const store = new PostgresWebhookStore({ client: db });
  await store.migrate();
  await store.migrate();
  return store;
});

describe("PostgresWebhookStore", () => {
  it("works in another schema and through the Prisma adapter", async () => {
    await db.exec(`CREATE SCHEMA app; ${postgresSchema("app.events")}`);
    const client = fromPrisma({
      $queryRawUnsafe: async (text, ...values) => (await db.query(text, values)).rows,
    });
    const store = new PostgresWebhookStore({ client, table: "app.events" });
    expect(await store.claim("k", "t", 100)).toBe("claimed");
    await sleep(200);
    await store.purge();
    expect((await db.query("SELECT * FROM app.events")).rows).toEqual([]);
  });

  it("refuses table names that are not identifiers", () => {
    for (const table of ['x"; DROP TABLE users; --', "a.b.c", ""]) {
      expect(() => postgresSchema(table)).toThrow(/invalid table name/);
    }
  });
});

describe("RedisWebhookStore", () => {
  it("adapts node-redis, and refuses unexpected answers", async () => {
    const calls: unknown[] = [];
    const client = fromNodeRedis({
      eval: async (_script, options) => {
        calls.push(options);
        return null;
      },
    });
    const store = new RedisWebhookStore({ client, prefix: "p" });
    await expect(store.claim("k", "t", 10)).rejects.toThrow(/unexpected answer/);
    expect(calls).toEqual([{ keys: ["p:k"], arguments: ["by:t", "10"] }]);
  });
});

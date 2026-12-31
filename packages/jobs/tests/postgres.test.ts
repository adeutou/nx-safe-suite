import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJobs, defineJob, fromPrisma, PostgresJobStore, postgresSchema } from "../src/index";
import { describeStore } from "./store-contract";

let db: PGlite;
beforeAll(async () => {
  db = await PGlite.create();
}, 60_000);
afterAll(() => db.close());

describeStore("PostgresJobStore", async () => {
  await db.exec("DROP TABLE IF EXISTS nss_jobs");
  const store = new PostgresJobStore({ client: db });
  await store.migrate();
  await store.migrate();
  return store;
});

describe("PostgresJobStore", () => {
  const job = defineJob<number>({ name: "mail", handler: () => {} });

  it("adds jobs in the transaction of the caller", async () => {
    await db.exec(`DROP TABLE IF EXISTS nss_jobs; ${postgresSchema()}`);
    const jobs = createJobs({ store: new PostgresJobStore({ client: db }), jobs: [job] });
    const failed = db.transaction(async (tx) => {
      await jobs.enqueue(job, 1, { tx });
      throw new Error("rollback");
    });
    await expect(failed).rejects.toThrow("rollback");
    expect(await jobs.count()).toMatchObject({ queued: 0 });
    await db.transaction((tx) => jobs.enqueue(job, 2, { tx }));
    expect(await jobs.list({ state: "queued" })).toMatchObject([{ payload: 2 }]);
  });

  it("works in another schema and through the Prisma adapter", async () => {
    await db.exec("CREATE SCHEMA IF NOT EXISTS app");
    const client = fromPrisma({
      $queryRawUnsafe: async (text, ...values) => (await db.query(text, values)).rows,
    });
    const store = new PostgresJobStore({ client, table: "app.jobs" });
    await store.migrate();
    const jobs = createJobs({ store, jobs: [job] });
    await jobs.enqueue(job, 1);
    expect(await jobs.drain()).toEqual({ completed: 1, retried: 0, dead: 0 });
  });

  it("refuses table names that are not identifiers", () => {
    for (const table of ['jobs"; DROP TABLE users; --', "a.b.c", ""]) {
      expect(() => postgresSchema(table)).toThrow(/invalid table name/);
    }
  });
});

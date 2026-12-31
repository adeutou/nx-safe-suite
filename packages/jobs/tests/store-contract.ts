import { beforeEach, describe, expect, it } from "vitest";
import type { JobStore, NewJob } from "../src/index";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let count = 0;
function newJob(options: Partial<NewJob> = {}): NewJob {
  return {
    id: `id-${++count}`,
    name: "mail",
    payload: { n: 1 },
    metadata: {},
    delayMs: 0,
    ...options,
  };
}

// Delays are long enough for slow machines: a call can take 100 ms on a busy one.

/** What every store must do. `create` returns an empty one. */
export function describeStore(name: string, create: () => Promise<JobStore<any>>): void {
  describe(name, () => {
    let store: JobStore<any>;
    const claim = (token = "w1", limit = 10, leaseMs = 60_000, names = ["mail"]) =>
      store.claim(names, limit, leaseMs, token);

    beforeEach(async () => {
      store = await create();
    });

    it("gives back what it was given", async () => {
      const payload = {
        text: "é\u0000\n\"quote\" 'single' $1 {}",
        n: 1.5,
        list: [],
        empty: {},
        nothing: null,
        json: '{"a":1}',
      };
      const job = newJob({ payload, metadata: { a: ["b"] }, idempotencyKey: "k:1" });
      const before = Date.now();
      const { job: record, created } = await store.insert(job);
      expect(created).toBe(true);
      expect(record).toEqual({
        id: job.id,
        name: "mail",
        state: "queued",
        payload,
        metadata: { a: ["b"] },
        idempotencyKey: "k:1",
        attempts: 0,
        errors: [],
        checkpoints: {},
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        availableAt: expect.any(Number),
      });
      expect(Math.abs(record.createdAt - before)).toBeLessThan(5_000);
      expect(await store.get(job.id)).toEqual(record);
      expect(await store.get("unknown")).toBeUndefined();
    });

    it.each([null, 12, "12", [], "null", true])("keeps the payload %j", async (payload) => {
      const { job } = await store.insert(newJob({ payload }));
      expect(job.payload).toEqual(payload);
      expect((await claim())[0]?.payload).toEqual(payload);
    });

    it("creates one job per name and idempotency key", async () => {
      const first = await store.insert(newJob({ idempotencyKey: "k" }));
      const again = await store.insert(newJob({ idempotencyKey: "k", payload: 2 }));
      expect(again.created).toBe(false);
      expect(again.job).toEqual(first.job);
      expect((await store.insert(newJob({ idempotencyKey: "k", name: "sms" }))).created).toBe(true);
      expect((await store.insert(newJob())).created).toBe(true);
      expect((await store.insert(newJob())).created).toBe(true);
    });

    it("creates one job when the same key arrives several times at once", async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.insert(newJob({ idempotencyKey: "k" }))),
      );
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(new Set(results.map((result) => result.job.id)).size).toBe(1);
    });

    it("claims due jobs once, oldest first, with a limit", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        ids.push((await store.insert(newJob())).job.id);
        await sleep(3);
      }
      const first = await claim("w1", 2);
      expect(first.map((job) => job.id)).toEqual(ids.slice(0, 2));
      expect(first[0]).toMatchObject({ state: "running", attempts: 1 });
      expect((await claim("w2")).map((job) => job.id)).toEqual(ids.slice(2));
      expect(await claim("w3")).toEqual([]);
    });

    it("never gives a job to two workers", async () => {
      for (let i = 0; i < 20; i++) await store.insert(newJob());
      const batches = await Promise.all(Array.from({ length: 10 }, (_, i) => claim(`w${i}`, 3)));
      const ids = batches.flat().map((job) => job.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(3);
    });

    it("only claims the names it is asked for", async () => {
      await store.insert(newJob({ name: "sms" }));
      const { job } = await store.insert(newJob({ name: "push" }));
      expect(await claim()).toEqual([]);
      const claimed = await claim("w1", 10, 60_000, ["mail", "push"]);
      expect(claimed.map(({ id }) => id)).toEqual([job.id]);
    });

    it("waits for the delay", async () => {
      await store.insert(newJob({ delayMs: 600 }));
      expect(await claim()).toEqual([]);
      await sleep(800);
      expect(await claim()).toHaveLength(1);
    });

    it("gives the jobs of a lost worker to another, and ignores the first", async () => {
      const { job } = await store.insert(newJob());
      await claim("w1", 1, 500);
      await sleep(700);
      expect(await claim("w2")).toMatchObject([{ id: job.id, attempts: 2 }]);
      expect(await store.update(job.id, "w1", { state: "completed", retentionMs: 1e6 })).toBe(
        false,
      );
      expect((await store.get(job.id))?.state).toBe("running");
      expect(await store.update(job.id, "w2", { state: "completed", retentionMs: 1e6 })).toBe(true);
      expect(await claim("w3")).toEqual([]);
    });

    it("renews a lease without changing the rest", async () => {
      const { job } = await store.insert(newJob());
      await claim("w1", 1, 600);
      const checkpoints = { step: { ok: true } };
      expect(await store.update(job.id, "w1", { state: "running", checkpoints })).toBe(true);
      expect(await store.update(job.id, "w1", { state: "running", delayMs: 60_000 })).toBe(true);
      await sleep(800);
      expect(await claim("w2")).toEqual([]);
      expect(await store.get(job.id)).toMatchObject({ attempts: 1, checkpoints });
    });

    it("queues a job again after a delay, with its errors", async () => {
      const { job } = await store.insert(newJob());
      await claim();
      const errors = [{ at: "2026-01-01T00:00:00.000Z", attempt: 1, name: "E", message: "é '" }];
      expect(await store.update(job.id, "w1", { state: "queued", delayMs: 600, errors })).toBe(
        true,
      );
      expect(await store.update(job.id, "w1", { state: "queued" })).toBe(false);
      expect(await claim("w2")).toEqual([]);
      await sleep(800);
      expect(await claim("w2")).toMatchObject([{ attempts: 2, errors }]);
    });

    it("can give an attempt back", async () => {
      const { job } = await store.insert(newJob());
      await claim();
      await store.update(job.id, "w1", { state: "queued", delayMs: 0, attempts: 0 });
      expect(await claim("w2")).toMatchObject([{ attempts: 1 }]);
    });

    it("forgets finished jobs and their keys once expired", async () => {
      const { job } = await store.insert(newJob({ idempotencyKey: "k" }));
      await claim();
      await store.update(job.id, "w1", { state: "completed", retentionMs: 600 });
      expect((await store.insert(newJob({ idempotencyKey: "k" }))).created).toBe(false);
      expect(await store.count()).toEqual({ queued: 0, running: 0, completed: 1, dead: 0 });
      await sleep(800);
      expect(await store.get(job.id)).toBeUndefined();
      expect(await store.list({ state: "completed" })).toEqual([]);
      expect(await store.count()).toEqual({ queued: 0, running: 0, completed: 0, dead: 0 });
      // Before any purge: the expired job must not block the key.
      const next = await store.insert(newJob({ idempotencyKey: "k", payload: "new" }));
      expect(next).toMatchObject({ created: true, job: { payload: "new", attempts: 0 } });
      await store.purge();
      expect(await store.get(next.job.id)).toBeDefined();
    });

    it("retries dead jobs only, and keeps them from expiring", async () => {
      const { job } = await store.insert(newJob({ idempotencyKey: "k" }));
      expect(await store.retry(job.id)).toBe(false);
      await claim();
      expect(await store.retry(job.id)).toBe(false);
      const checkpoints = { paid: 1 };
      await store.update(job.id, "w1", { state: "running", checkpoints });
      await store.update(job.id, "w1", { state: "dead", retentionMs: 600 });
      expect(await claim("w2")).toEqual([]);
      expect(await store.retry(job.id)).toBe(true);
      await sleep(800);
      await store.purge();
      const retried = (await claim("w2"))[0];
      expect(retried).toMatchObject({ id: job.id, attempts: 1, checkpoints });
      expect(retried).not.toHaveProperty("expiresAt");
      expect((await store.insert(newJob({ idempotencyKey: "k" }))).created).toBe(false);
      expect(await store.retry("unknown")).toBe(false);
    });

    it("lists by state and name, latest first, by pages", async () => {
      const ids: string[] = [];
      for (const jobName of ["mail", "sms", "mail", "mail"]) {
        ids.push((await store.insert(newJob({ name: jobName }))).job.id);
        await sleep(3);
      }
      const list = async (options: object) =>
        (await store.list({ state: "queued", ...options })).map((job) => job.id);
      const [a, b, c, d] = ids;
      expect(await list({})).toEqual([d, c, b, a]);
      expect(await list({ name: "mail" })).toEqual([d, c, a]);
      expect(await list({ name: "mail", limit: 1, offset: 1 })).toEqual([c]);
      expect(await store.list({ state: "dead" })).toEqual([]);
    });

    it("removes jobs, except those being run", async () => {
      const { job } = await store.insert(newJob({ idempotencyKey: "k" }));
      await claim("w1", 1, 500);
      expect(await store.remove(job.id)).toBe(false);
      await sleep(700);
      expect(await store.remove(job.id)).toBe(true);
      expect(await store.remove(job.id)).toBe(false);
      expect(await claim()).toEqual([]);
      expect(await store.count()).toEqual({ queued: 0, running: 0, completed: 0, dead: 0 });
      expect((await store.insert(newJob({ idempotencyKey: "k" }))).created).toBe(true);
    });
  });
}

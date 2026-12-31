import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
  createJobs,
  defineJob,
  InvalidPayloadError,
  JobTimeoutError,
  MemoryJobStore,
  PermanentError,
  RetryLaterError,
  WorkerStoppedError,
} from "../src/index";
import type { Job, JobEvent, JobsOptions } from "../src/index";
import { sleep } from "./store-contract";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(jobList: Job<any, any>[], options: Partial<JobsOptions> = {}) {
  const store = new MemoryJobStore();
  const events: JobEvent[] = [];
  const errors: unknown[] = [];
  const jobs = createJobs({
    store,
    jobs: jobList,
    onEvent: (event) => events.push(event),
    onError: (error) => errors.push(error),
    ...options,
  });
  return { store, jobs, events, errors, types: () => events.map((event) => event.type) };
}

const now = { backoff: { initial: 0 } };

function failing(times: number, options: object = {}) {
  let calls = 0;
  const job = defineJob({
    name: "flaky",
    ...now,
    ...options,
    handler: () => {
      if (++calls <= times) throw new Error(`failure ${calls}`);
    },
  });
  return { job, calls: () => calls };
}

describe("defineJob", () => {
  it("infers payloads from the schema", () => {
    const job = defineJob({
      name: "a",
      schema: z.object({ at: z.coerce.date(), n: z.number().default(1) }),
      handler: (payload) => {
        expectTypeOf(payload).toEqualTypeOf<{ at: Date; n: number }>();
      },
    });
    const { jobs } = setup([job]);
    const plain = defineJob<{ id: string }>({ name: "b", handler: ({ id }) => id });
    const none = defineJob({ name: "c", handler: () => {} });
    // Only checked by the compiler.
    const _types = () => {
      void jobs.enqueue(plain, { id: "1" });
      void jobs.enqueue(none);
      void jobs.enqueue(none, undefined, { delay: "1m" });
      // @ts-expect-error wrong type
      void jobs.enqueue(plain, { id: 1 });
      // @ts-expect-error the payload is required
      void jobs.enqueue(plain);
      // @ts-expect-error no transactions with this store
      void jobs.enqueue(none, undefined, { tx: {} });
    };
  });

  it("rejects invalid settings", () => {
    const handler = () => {};
    expect(() => defineJob({ name: "", handler })).toThrow(/name is required/);
    expect(() => defineJob({ name: "a", maxAttempts: 0, handler })).toThrow(/maxAttempts/);
    expect(() => defineJob({ name: "a", timeout: "5 minutes", handler })).toThrow(/duration/);
    expect(() => defineJob({ name: "a", backoff: { factor: 0.5 }, handler })).toThrow(/factor/);
    const job = defineJob({ name: "a", handler });
    expect(() => setup([job, job])).toThrow(/two jobs are named "a"/);
    expect(() => setup([job], { lease: 0 })).toThrow(/lease/);
    expect(() => setup([job], { concurrency: 0 })).toThrow(/concurrency/);
  });

  it("grows the wait exponentially, up to a limit", () => {
    const backoff = { initial: "1s", max: "10s", jitter: false } as const;
    const job = defineJob({ name: "a", backoff, handler: () => {} });
    const waits = [1, 2, 3, 4, 5, 2000].map((attempt) => job.delayAfter(attempt, null));
    expect(waits).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  it("spreads retries between half of the wait and all of it", () => {
    const job = defineJob({ name: "a", backoff: { initial: 1000 }, handler: () => {} });
    const waits = Array.from({ length: 200 }, () => job.delayAfter(1, null));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(500);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1000);
    expect(new Set(waits).size).toBeGreaterThan(100);
  });
});

describe("enqueue", () => {
  it("checks payloads as the worker will receive them", async () => {
    const seen: unknown[] = [];
    const coerced = defineJob({
      name: "ok",
      schema: z.object({ at: z.coerce.date() }),
      handler: ({ at }) => seen.push(at),
    });
    const strict = defineJob({
      name: "strict",
      schema: z.object({ at: z.date() }),
      handler: () => {},
    });
    const { jobs } = setup([coerced, strict]);
    const at = new Date(0);
    await jobs.enqueue(coerced, { at });
    await jobs.drain();
    expect(seen).toEqual([at]);
    // A date becomes a string in the queue: better to know now.
    const failure = jobs.enqueue(strict, { at });
    await expect(failure).rejects.toBeInstanceOf(InvalidPayloadError);
    await expect(failure).rejects.toMatchObject({ issues: [expect.stringMatching(/^at: /)] });
  });

  it("creates one job per idempotency key", async () => {
    const run = vi.fn();
    const job = defineJob<number>({ name: "a", handler: run });
    const { jobs, types } = setup([job]);
    const first = await jobs.enqueue(job, 1, { idempotencyKey: "k" });
    const second = await jobs.enqueue(job, 2, { idempotencyKey: "k" });
    await jobs.drain();
    const third = await jobs.enqueue(job, 3, { idempotencyKey: "k" });
    expect(first).toEqual({ id: first.id, created: true, state: "queued" });
    expect(second).toEqual({ id: first.id, created: false, state: "queued" });
    expect(third).toEqual({ id: first.id, created: false, state: "completed" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(types()).toEqual(["enqueued", "deduplicated", "started", "completed", "deduplicated"]);
  });

  it("supports delays and dates", async () => {
    vi.useFakeTimers();
    const job = defineJob<string>({ name: "a", handler: () => {} });
    const { jobs } = setup([job]);
    await jobs.enqueue(job, "delay", { delay: "1h" });
    await jobs.enqueue(job, "date", { runAt: new Date(Date.now() + 60_000) });
    await jobs.enqueue(job, "past", { runAt: new Date(0) });
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
    vi.advanceTimersByTime(60_000);
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
    vi.advanceTimersByTime(3_600_000);
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
  });

  it("merges metadata and gives it to the handler", async () => {
    let seen: unknown;
    const job = defineJob({ name: "a", handler: (_, ctx) => void (seen = ctx.metadata) });
    const { jobs } = setup([job], { metadata: async () => ({ correlationId: "c1", a: 1 }) });
    await jobs.enqueue(job, undefined, { metadata: { a: 2 } });
    await jobs.drain();
    expect(seen).toEqual({ correlationId: "c1", a: 2 });
  });

  it("refuses mistakes", async () => {
    const job = defineJob<unknown>({ name: "a", handler: () => {} });
    const other = defineJob({ name: "b", handler: () => {} });
    const { jobs } = setup([job]);
    await expect(jobs.enqueue(other)).rejects.toThrow(/"b" is missing/);
    await expect(jobs.enqueue(job, 1, { idempotencyKey: "" })).rejects.toThrow(/idempotencyKey/);
    await expect(jobs.enqueue(job, 1, { runAt: new Date(NaN) })).rejects.toThrow(/runAt/);
    await expect(jobs.enqueue(job, 1, { delay: "soon" })).rejects.toThrow(/invalid duration/);
    await expect(jobs.enqueue(job, 10n)).rejects.toThrow(/BigInt/);
  });
});

describe("retries", () => {
  it("runs a job again until it succeeds", async () => {
    const { job, calls } = failing(2);
    const { jobs, types } = setup([job]);
    const { id } = await jobs.enqueue(job);
    expect(await jobs.drain()).toEqual({ completed: 1, retried: 2, dead: 0 });
    expect(calls()).toBe(3);
    expect(await jobs.get(id)).toMatchObject({
      state: "completed",
      attempts: 3,
      errors: [
        { attempt: 1, name: "Error", message: "failure 1" },
        { attempt: 2, name: "Error", message: "failure 2" },
      ],
    });
    expect(types().filter((type) => type === "retrying")).toHaveLength(2);
  });

  it("waits longer after each failure", async () => {
    vi.useFakeTimers();
    const { job, calls } = failing(9, { backoff: { initial: "10s", jitter: false } });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    await jobs.drain();
    vi.advanceTimersByTime(9_999);
    await jobs.drain();
    expect(calls()).toBe(1);
    vi.advanceTimersByTime(1);
    await jobs.drain();
    expect(calls()).toBe(2);
    vi.advanceTimersByTime(19_999);
    await jobs.drain();
    expect(calls()).toBe(2);
    vi.advanceTimersByTime(1);
    await jobs.drain();
    expect(calls()).toBe(3);
  });

  it("lets the handler choose the delay", async () => {
    const job = defineJob({
      name: "a",
      handler: () => {
        throw new RetryLaterError("rate limited", "2m");
      },
    });
    const { jobs, events } = setup([job]);
    await jobs.enqueue(job);
    await jobs.drain();
    expect(events.at(-1)).toMatchObject({ type: "retrying", delayMs: 120_000 });
  });

  it("does not retry what cannot succeed", async () => {
    const job = defineJob({
      name: "a",
      handler: () => {
        throw new PermanentError("unknown customer");
      },
    });
    const { jobs, events } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 0, dead: 1 });
    expect(events.at(-1)).toMatchObject({ type: "dead", job: { state: "dead", attempts: 1 } });
  });

  it("gives up on payloads that the current code does not accept", async () => {
    const store = new MemoryJobStore();
    const handler = vi.fn();
    const v1 = defineJob<unknown>({ name: "a", handler });
    const v2 = defineJob({ name: "a", schema: z.object({ id: z.string() }), handler });
    await setup([v1], { store }).jobs.enqueue(v1, { id: 1 });
    const { jobs } = setup([v2], { store });
    expect(await jobs.drain()).toMatchObject({ dead: 1 });
    expect(handler).not.toHaveBeenCalled();
    const [dead] = await jobs.deadLetters.list();
    expect(dead?.errors[0]?.message).toMatch(/Invalid payload for job "a": id/);
  });

  it("gives up when the backoff function is broken, instead of looping", async () => {
    const { job } = failing(9, { backoff: () => -1 });
    const { jobs, errors } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toMatchObject({ dead: 1 });
    expect(errors).toHaveLength(1);
  });

  it("survives anything a handler throws", async () => {
    const thrown = [undefined, null, "text", Object.create(null), Object.freeze({ a: 1 })];
    const job = defineJob<number>({
      name: "a",
      maxAttempts: 1,
      handler: (i) => {
        throw thrown[i];
      },
    });
    const { jobs } = setup([job]);
    for (const i of thrown.keys()) await jobs.enqueue(job, i);
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 0, dead: thrown.length });
  });
});

describe("dead-letter queue", () => {
  it("keeps failed jobs, and runs them again on request", async () => {
    const { job, calls } = failing(3, { maxAttempts: 3 });
    const { jobs } = setup([job]);
    const { id } = await jobs.enqueue(job);
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 2, dead: 1 });
    expect(await jobs.deadLetters.list()).toMatchObject([
      { id, state: "dead", attempts: 3, errors: [{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }] },
    ]);
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 0, dead: 0 });

    expect(await jobs.deadLetters.retry(id)).toBe(true);
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
    expect(calls()).toBe(4);
    expect(await jobs.deadLetters.list()).toEqual([]);
  });

  it("retries all of them, or those with a name", async () => {
    let broken = true;
    const define = (name: string) =>
      defineJob({
        name,
        maxAttempts: 1,
        handler: () => {
          if (broken) throw new Error("down");
        },
      });
    const [a, b] = [define("a"), define("b")];
    const { jobs } = setup([a, b]);
    for (let i = 0; i < 120; i++) await jobs.enqueue(a);
    await jobs.enqueue(b);
    await jobs.drain({ concurrency: 50 });
    broken = false;
    expect(await jobs.deadLetters.retryAll({ name: "b" })).toBe(1);
    expect(await jobs.deadLetters.retryAll()).toBe(120);
    expect(await jobs.drain({ concurrency: 50 })).toEqual({ completed: 121, retried: 0, dead: 0 });
  });

  it("buries a job that keeps taking its worker down", async () => {
    const handler = vi.fn();
    const job = defineJob({ name: "a", maxAttempts: 2, handler });
    const { jobs, store } = setup([job]);
    const { id } = await jobs.enqueue(job);
    for (let i = 0; i < 2; i++) {
      await store.claim(["a"], 1, 5, `crashed-${i}`);
      await sleep(10);
    }
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 0, dead: 1 });
    expect(handler).not.toHaveBeenCalled();
    expect(await jobs.get(id)).toMatchObject({
      attempts: 2,
      errors: [{ message: expect.stringContaining("worker disappeared") }],
    });
  });

  it("prints dead jobs when nobody listens", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job } = failing(1, { maxAttempts: 1 });
    const { jobs } = setup([job], { onEvent: undefined });
    await jobs.enqueue(job);
    await jobs.drain();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('"flaky"'),
      expect.objectContaining({ message: "failure 1" }),
    );
  });
});

describe("ctx.once", () => {
  it("does not repeat finished steps in later attempts", async () => {
    const charge = vi.fn(async () => ({ chargeId: "ch_1" }));
    const results: unknown[] = [];
    let mailDown = true;
    const ids = new Set<string>();
    const job = defineJob({
      name: "order",
      ...now,
      handler: async (_, ctx) => {
        ids.add(ctx.id);
        results.push(await ctx.once("charge", charge));
        await ctx.once("nothing", () => {});
        await ctx.once("__proto__", () => 1);
        if (mailDown) {
          mailDown = false;
          throw new Error("mail is down");
        }
      },
    });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toEqual({ completed: 1, retried: 1, dead: 0 });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ chargeId: "ch_1" }, { chargeId: "ch_1" }]);
    expect(ids.size).toBe(1);
  });

  it("runs a failed step again", async () => {
    const step = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue(5);
    const job = defineJob({ name: "a", ...now, handler: (_, ctx) => ctx.once("s", step) });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toMatchObject({ completed: 1, retried: 1 });
    expect(step).toHaveBeenCalledTimes(2);
  });

  it("saves every step when they run in parallel", async () => {
    const steps = vi.fn(async (i: number) => (await sleep(5 - i), i));
    let failed = false;
    const job = defineJob({
      name: "a",
      ...now,
      handler: async (_, ctx) => {
        const once = (i: number) => ctx.once(`s${i}`, () => steps(i));
        expect(await Promise.all([0, 1, 2, 3, 3].map(once))).toEqual([0, 1, 2, 3, 3]);
        if (!failed) {
          failed = true;
          throw new Error("x");
        }
      },
    });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toMatchObject({ completed: 1, retried: 1 });
    expect(steps).toHaveBeenCalledTimes(4);
  });
});

describe("running", () => {
  it("lets jobs enqueue others, and drains them too", async () => {
    const child = defineJob<number>({ name: "child", handler: () => {} });
    const parent = defineJob({
      name: "parent",
      handler: async (_, ctx) => {
        await ctx.enqueue(child, 1, { idempotencyKey: ctx.id });
      },
    });
    const { jobs } = setup([parent, child]);
    await jobs.enqueue(parent);
    expect(await jobs.drain()).toMatchObject({ completed: 2 });
  });

  it("respects the concurrency, the limit and the duration", async () => {
    let active = 0;
    let most = 0;
    const job = defineJob({
      name: "a",
      handler: async () => {
        most = Math.max(most, ++active);
        await sleep(20);
        active--;
      },
    });
    const { jobs } = setup([job], { concurrency: 3 });
    for (let i = 0; i < 20; i++) await jobs.enqueue(job);
    expect(await jobs.drain({ limit: 7 })).toMatchObject({ completed: 7 });
    expect(most).toBe(3);
    const { completed } = await jobs.drain({ maxDuration: 30 });
    expect(completed).toBeGreaterThan(0);
    expect(completed).toBeLessThan(13);
    expect(active).toBe(0);
  });

  it("stops waiting for jobs that take too long", async () => {
    let reason: unknown;
    const job = defineJob({
      name: "a",
      timeout: 30,
      maxAttempts: 1,
      handler: (_, ctx) => {
        ctx.signal.addEventListener("abort", () => (reason = ctx.signal.reason));
        return new Promise(() => {}); // ignores the signal
      },
    });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    expect(await jobs.drain()).toMatchObject({ dead: 1 });
    expect(reason).toBeInstanceOf(JobTimeoutError);
    expect((await jobs.deadLetters.list())[0]?.errors[0]?.name).toBe("JobTimeoutError");
  });

  it("renews the lease of long jobs", async () => {
    const run = vi.fn(() => sleep(1500));
    const job = defineJob({ name: "a", handler: run });
    const { jobs, store } = setup([job], { lease: 400 });
    await jobs.enqueue(job);
    const [first, second] = await Promise.all([
      jobs.drain(),
      sleep(1000).then(() => store.claim(["a"], 1, 1000, "other")),
    ]);
    expect(second).toEqual([]);
    expect(first).toMatchObject({ completed: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("ignores the result of a job that was taken over", async () => {
    const store = new MemoryJobStore();
    let aborted = false;
    const job = defineJob({
      name: "a",
      handler: async (_, ctx) => {
        // Another worker took it, e.g. after this process was frozen.
        vi.spyOn(store, "update").mockResolvedValue(false);
        ctx.signal.addEventListener("abort", () => (aborted = true));
        await sleep(60);
      },
    });
    const { jobs, types } = setup([job], { store, lease: 60 });
    await jobs.enqueue(job);
    expect(await jobs.drain()).toEqual({ completed: 0, retried: 0, dead: 0 });
    expect(aborted).toBe(true);
    expect(types().at(-1)).toBe("lost");
  });

  it("tries to save results again when the store fails", async () => {
    const { job, calls } = failing(0);
    const { jobs, store, errors } = setup([job]);
    await jobs.enqueue(job);
    vi.spyOn(store, "update").mockRejectedValueOnce(new Error("connection reset"));
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
    expect(calls()).toBe(1);
    expect(errors).toMatchObject([{ message: "connection reset" }]);
  });

  it("wraps each attempt, and sees its errors", async () => {
    const seen: unknown[] = [];
    const { job } = failing(1);
    const { jobs } = setup([job], {
      wrap: async (record, run) => {
        try {
          await run();
          seen.push([record.name, "ok"]);
        } catch (error) {
          seen.push([record.name, (error as Error).message]);
          throw error;
        }
      },
    });
    await jobs.enqueue(job);
    await jobs.drain();
    expect(seen).toEqual([
      ["flaky", "failure 1"],
      ["flaky", "ok"],
    ]);
  });

  it("is not affected by failing listeners", async () => {
    const { job } = failing(0);
    const { jobs, errors } = setup([job], {
      onEvent: () => Promise.reject(new Error("listener")),
    });
    await jobs.enqueue(job);
    expect(await jobs.drain()).toMatchObject({ completed: 1 });
    expect(errors).toHaveLength(3);
  });
});

describe("work", () => {
  it("runs jobs as they arrive, then stops", async () => {
    const seen: number[] = [];
    const job = defineJob<number>({ name: "a", handler: (n) => void seen.push(n) });
    const { jobs } = setup([job]);
    // Much longer than the test: enqueue() wakes the worker up.
    const worker = jobs.work({ pollInterval: "1h" });
    await sleep(10);
    await jobs.enqueue(job, 1);
    await vi.waitFor(() => expect(seen).toEqual([1]));
    await worker.stop();
    await jobs.enqueue(job, 2);
    await sleep(20);
    expect(seen).toEqual([1]);
  });

  it("waits for running jobs when it stops", async () => {
    let started = false;
    let done = false;
    const job = defineJob({
      name: "a",
      handler: async () => {
        started = true;
        await sleep(40);
        done = true;
      },
    });
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    const worker = jobs.work();
    await vi.waitFor(() => expect(started).toBe(true));
    await worker.stop();
    expect(done).toBe(true);
  });

  it("queues again what does not finish in time, without using an attempt", async () => {
    let started = false;
    let reason: unknown;
    const job = defineJob({
      name: "a",
      handler: async (_, ctx) => {
        started = true;
        await sleep(500);
        reason = ctx.signal.reason;
        await sleep(500);
      },
    });
    const { jobs, types } = setup([job]);
    const { id } = await jobs.enqueue(job);
    const worker = jobs.work();
    await vi.waitFor(() => expect(started).toBe(true));
    await worker.stop({ timeout: 20 });
    expect(await jobs.get(id)).toMatchObject({ state: "queued", attempts: 0, errors: [] });
    expect(types().at(-1)).toBe("interrupted");
    await sleep(700);
    expect(reason).toBeInstanceOf(WorkerStoppedError);
  });

  it("keeps going when the store is down for a while", async () => {
    const { job, calls } = failing(0);
    const { jobs, store, errors } = setup([job]);
    vi.spyOn(store, "claim")
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"));
    await jobs.enqueue(job);
    const worker = jobs.work({ pollInterval: 5 });
    await vi.waitFor(() => expect(calls()).toBe(1), 5000);
    await worker.stop();
    expect(calls()).toBe(1);
    expect(errors).toHaveLength(2);
  });
});

describe("route", () => {
  const request = (authorization?: string) =>
    new Request("http://x/api/jobs", { headers: authorization ? { authorization } : {} });

  it("drains the queue for those who know the secret", async () => {
    const { job, calls } = failing(0);
    const { jobs } = setup([job]);
    await jobs.enqueue(job);
    const route = jobs.route({ secret: "s3cret", limit: 5 });
    for (const header of [undefined, "Bearer", "Bearer wrong", "s3cret", "bearer s3cret "]) {
      expect((await route(request(header))).status).toBe(401);
    }
    expect(calls()).toBe(0);
    const response = await route(request("Bearer s3cret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ completed: 1, retried: 0, dead: 0 });
  });

  it.each([undefined, ""])("refuses everything when the secret is %j", async (secret) => {
    const { jobs, errors } = setup([]);
    const route = jobs.route({ secret });
    expect((await route(request("Bearer undefined"))).status).toBe(500);
    expect((await route(request("Bearer "))).status).toBe(500);
    expect(errors).toHaveLength(2);
  });

  it("does not reveal errors of the store", async () => {
    const { jobs, store } = setup([failing(0).job]);
    vi.spyOn(store, "claim").mockRejectedValue(new Error("password=hunter2"));
    const response = await jobs.route({ secret: "s" })(request("Bearer s"));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("hunter2");
  });
});

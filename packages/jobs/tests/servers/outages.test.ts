// What the READMEs promise when processes die and servers disappear, with real ones.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createJobs,
  defineJob,
  fromIoredis,
  PostgresJobStore,
  RedisJobStore,
} from "../../src/index";

const { REDIS_URL, DATABASE_URL } = process.env;
if (!REDIS_URL || !DATABASE_URL) throw new Error("REDIS_URL and DATABASE_URL are required.");

const run = `nss_test_${randomUUID().slice(0, 8)}`;
const redis = new Redis(REDIS_URL);
const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
const WORKER = "node_modules/.cache/nss-tests";

beforeAll(async () => {
  await pool.query(`CREATE SCHEMA ${run}`);
  await build({
    entry: ["tests/servers/crash-worker.ts"],
    outDir: WORKER,
    format: "esm",
    skipNodeModulesBundle: true,
    silent: true,
    config: false,
  });
}, 60_000);

afterAll(async () => {
  const keys = await redis.keys(`*${run}*`);
  if (keys.length > 0) await redis.del(...keys);
  await pool.query(`DROP SCHEMA ${run} CASCADE`);
  await Promise.all([redis.quit(), pool.end()]);
});

async function createStore(kind: string, name: string) {
  if (kind === "redis") return new RedisJobStore({ client: fromIoredis(redis), prefix: name });
  const store = new PostgresJobStore({ client: pool, table: name });
  await store.migrate();
  return store;
}

const range = (length: number) => Array.from({ length }, (_, n) => n);

describe.each(["redis", "postgres"])("with %s", (kind) => {
  it("finishes every job although workers are killed", { timeout: 60_000 }, async () => {
    const name = `${run}.crash_${kind}`;
    const ledger = `${run}.ledger_${kind}`;
    await pool.query(`CREATE TABLE ${ledger} (n int, what text)`);
    const store = await createStore(kind, name);
    const job = defineJob<number>({ name: "n", maxAttempts: 20, handler: () => {} });
    const jobs = createJobs({ store, jobs: [job] });
    await Promise.all(range(100).map((n) => jobs.enqueue(job, n)));

    const start = (mode: "dies" | "lives") =>
      spawn(process.execPath, [`${WORKER}/crash-worker.js`, kind, name, ledger, mode], {
        stdio: ["ignore", "ignore", "inherit"],
      });
    for (let kill = 0; kill < 4; kill++) await once(start("dies"), "exit");
    const workers = [start("lives"), start("lives")];
    try {
      await expect
        .poll(() => jobs.count(), { timeout: 40_000, interval: 100 })
        .toMatchObject({ queued: 0, running: 0, completed: 100, dead: 0 });
    } finally {
      for (const worker of workers) worker.kill("SIGKILL");
    }

    const records = await jobs.list({ state: "completed", limit: 100 });
    const retried = records.filter(({ attempts }) => attempts > 1);
    expect(retried.length).toBeGreaterThanOrEqual(4);
    const { rows } = await pool.query(
      `SELECT what, count(DISTINCT n)::int AS jobs, count(*)::int AS runs FROM ${ledger}
       GROUP BY what ORDER BY what DESC`,
    );
    const [steps, ends] = rows;
    expect(steps.jobs).toBe(100);
    expect(ends.jobs).toBe(100);
    // `ctx.once` spared the saved step to at least the four jobs that killed their worker.
    expect(steps.runs - 100).toBeLessThanOrEqual(retried.length - 4);
  });

  it("carries on after the server was unreachable", { timeout: 60_000 }, async () => {
    const name = `${run}.outage_${kind}`;
    const direct = await createStore(kind, name);
    const proxy = await openProxy(new URL(kind === "redis" ? REDIS_URL : DATABASE_URL));
    const workerRedis = new Redis(proxy.url(REDIS_URL), {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      retryStrategy: () => 100,
    });
    workerRedis.on("error", () => {});
    const workerPool = new Pool({ connectionString: proxy.url(DATABASE_URL), max: 3 });
    workerPool.on("error", () => {});

    const finished = new Set<number>();
    const job = defineJob<number>({
      name: "n",
      maxAttempts: 20,
      handler: async (n) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        finished.add(n);
      },
    });
    const problems: unknown[] = [];
    const jobs = createJobs({ store: direct, jobs: [job] });
    await Promise.all(range(100).map((n) => jobs.enqueue(job, n)));
    const worker = createJobs({
      store:
        kind === "redis"
          ? new RedisJobStore({ client: fromIoredis(workerRedis), prefix: name })
          : new PostgresJobStore({ client: workerPool, table: name }),
      jobs: [job],
      lease: 1000,
      concurrency: 5,
      onError: (error) => problems.push(error),
    }).work({ pollInterval: 50 });

    try {
      await expect.poll(() => finished.size, { timeout: 10_000 }).toBeGreaterThan(10);
      await proxy.cut();
      const before = finished.size;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // Only the jobs that were already running could go on.
      expect(finished.size).toBeLessThanOrEqual(before + 5);
      await proxy.restore();
      await expect
        .poll(() => jobs.count(), { timeout: 30_000, interval: 100 })
        .toMatchObject({ queued: 0, running: 0, completed: 100, dead: 0 });
    } finally {
      await proxy.restore();
      await worker.stop();
      workerRedis.disconnect();
      await workerPool.end();
      await proxy.close();
    }
    expect(finished.size).toBe(100);
    expect(problems.length).toBeGreaterThan(0);
  });
});

/** Stands between the worker and the server, to cut the connection. */
async function openProxy(target: URL) {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on("error", () => {});
      from.on("close", () => {
        sockets.delete(from);
        to.destroy();
      });
      from.pipe(to);
    }
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const cut = async () => {
    if (!server.listening) return;
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  await listen(0);
  const { port } = server.address() as AddressInfo;
  return {
    url(original: string) {
      const url = new URL(original);
      url.host = `127.0.0.1:${port}`;
      return url.href;
    },
    cut,
    restore: async () => {
      if (!server.listening) await listen(port);
    },
    close: cut,
  };
}

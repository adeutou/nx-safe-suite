# @nx-safe-suite/jobs

> Background jobs for Next.js with retries, exponential backoff, a dead-letter queue and idempotency, on the Postgres or Redis you already have.

[![npm](https://img.shields.io/npm/v/@nx-safe-suite/jobs)](https://www.npmjs.com/package/@nx-safe-suite/jobs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Install](#install)
- [Quick start](#quick-start)
- [Running jobs](#running-jobs)
- [Retries and backoff](#retries-and-backoff)
- [Dead-letter queue](#dead-letter-queue)
- [Idempotency](#idempotency)
- [Stores](#stores)
- [Guarantees](#guarantees)
- [Timeouts and lost workers](#timeouts-and-lost-workers)
- [Monitoring](#monitoring)
- [Testing](#testing)
- [Options](#options)

## Install

```bash
pnpm add @nx-safe-suite/jobs
```

No dependencies. Payload validation works with `zod` 3 or 4 if you use it.

## Quick start

```ts
// lib/jobs.ts
import { Pool } from "pg";
import { z } from "zod";
import { createJobs, defineJob, PostgresJobStore } from "@nx-safe-suite/jobs";

export const sendInvoice = defineJob({
  name: "invoice.send",
  schema: z.object({ orderId: z.string() }),
  handler: async ({ orderId }, ctx) => {
    const url = await ctx.once("pdf", () => uploadInvoice(orderId));
    await sendEmail({ url, idempotencyKey: ctx.id });
  },
});

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const jobs = createJobs({
  store: new PostgresJobStore({ client: pool }),
  jobs: [sendInvoice],
});
```

Add a job from a Route Handler or a Server Action:

```ts
await jobs.enqueue(sendInvoice, { orderId }, { idempotencyKey: orderId });
```

`enqueue` also accepts `delay: "10m"`, `runAt: date` and `metadata`. It throws an `InvalidPayloadError` if the payload does not match the schema. Payloads are stored as JSON, so dates become strings: use `z.coerce.date()` for them.

Then [create the table](#postgres) and choose how to run the jobs.

## Running jobs

### On serverless platforms

Call a route from a scheduler:

```ts
// app/api/jobs/route.ts
import { jobs } from "@/lib/jobs";

export const maxDuration = 60;
export const GET = jobs.route({ secret: process.env.CRON_SECRET, maxDuration: "45s" });
```

```json
{ "crons": [{ "path": "/api/jobs", "schedule": "* * * * *" }] }
```

The route requires the header `Authorization: Bearer <secret>`, which Vercel Cron sends when `CRON_SECRET` is set. It starts jobs for up to `maxDuration`, then waits for those that are running, so leave some margin below the limit of the platform.

To run a job right after the response instead of at the next minute, also drain the queue with `after`. The scheduled route remains necessary for retries.

```ts
import { after } from "next/server";

await jobs.enqueue(sendInvoice, { orderId });
after(() => jobs.drain({ maxDuration: "20s" }));
```

### On a server

Run a separate process:

```ts
// worker.ts
import { jobs } from "./lib/jobs";

const worker = jobs.work({ concurrency: 10 });

process.on("SIGTERM", async () => {
  await worker.stop(); // waits for the running jobs, up to 25 seconds
  process.exit(0);
});
```

You can start as many workers as you want. Jobs still running when `stop` gives up are queued again, without using up an attempt.

## Retries and backoff

A job that throws is tried again, up to 5 times in total. The wait doubles after each failure, from 5 seconds to at most 1 hour, with some randomness so that jobs that failed together do not all come back together.

```ts
defineJob({
  name: "crm.sync",
  maxAttempts: 8,
  backoff: { initial: "30s", factor: 3, max: "6h" }, // or (attempt, error) => "1m"
  timeout: "2m",
  handler: async () => {
    const response = await fetch("https://crm.example.com/sync", { method: "POST" });
    if (response.status === 429) {
      throw new RetryLaterError("Rate limited", `${response.headers.get("retry-after") ?? 60}s`);
    }
    if (response.status === 400) {
      throw new PermanentError("The CRM rejects this request"); // do not retry
    }
    if (!response.ok) throw new Error(`CRM error ${response.status}`);
  },
});
```

## Dead-letter queue

A job goes to the dead-letter queue when it has used all its attempts, throws a `PermanentError`, or has a payload that its schema no longer accepts. It is kept for 30 days with its last 10 errors.

```ts
const failed = await jobs.deadLetters.list({ name: "invoice.send", limit: 20 });
failed[0]?.errors; // [{ at, attempt, name, message }]

await jobs.deadLetters.retry(failed[0]!.id); // all its attempts again
await jobs.deadLetters.retryAll({ name: "invoice.send" }); // once the bug is fixed
await jobs.remove(failed[0]!.id);
```

> Payloads and error messages are stored as they are. Keep secrets out of them, and protect any page that displays them.

By default, dead jobs are printed with `console.error`. Use [`onEvent`](#monitoring) to be alerted.

## Idempotency

Jobs run **at least once**. If a process is killed after a job did its work but before this was recorded, the job runs again. No queue can avoid this, so make handlers safe to repeat. Three tools help:

**1. Do not add the same job twice.** Jobs of the same name with the same `idempotencyKey` are created once, e.g. when a user double-clicks or a webhook is delivered twice:

```ts
const { id, created } = await jobs.enqueue(
  sendInvoice,
  { orderId },
  { idempotencyKey: `invoice:${orderId}` },
);
```

The key is remembered while the job is waiting or running, then for 1 day once completed or 30 days once dead. This includes dead jobs: retry them rather than adding them again.

**2. Do not repeat finished steps.** `ctx.once` saves the result of a step, and later attempts get it back:

```ts
defineJob<{ orderId: string }>({
  name: "order.process",
  handler: async ({ orderId }, ctx) => {
    const charge = await ctx.once("charge", () => chargeCustomer(orderId, ctx.id));
    await ctx.once("email", () => sendReceipt(orderId, charge.id));
  },
});
```

**3. Let other services detect repetitions.** `ctx.id` is the same for all the attempts of a job. Send it as the idempotency key of your payment or email provider. This covers the moment between the call and the saving of its result, which `ctx.once` alone cannot.

## Stores

### Postgres

Requires Postgres 12 or later. Add the table to your migrations with the SQL returned by `postgresSchema()`, or call `await store.migrate()` from a deployment script.

A `Pool` from `pg` can be used directly. For Prisma:

```ts
import { fromPrisma, PostgresJobStore } from "@nx-safe-suite/jobs";

const store = new PostgresJobStore({ client: fromPrisma(prisma), table: "nss_jobs" });
```

For any other client, pass an object with a `query(text, params)` method that returns `{ rows }`.

**Transactions.** Add the job in the same transaction as your data. Either both are saved or neither is, so no order is left without its invoice:

```ts
await prisma.$transaction(async (tx) => {
  const order = await tx.order.create({ data });
  await jobs.enqueue(sendInvoice, { orderId: order.id }, { tx: fromPrisma(tx) });
});
```

With `pg`, pass the client on which you ran `BEGIN`.

### Redis

```ts
import { Redis } from "ioredis";
import { fromIoredis, RedisJobStore } from "@nx-safe-suite/jobs";

const store = new RedisJobStore({ client: fromIoredis(new Redis(process.env.REDIS_URL!)) });
```

Use `fromNodeRedis` for `redis`. Clients from `@upstash/redis` need no adapter. Requires Redis 5 or later. With Redis 5, give `RESP: 2` to `createClient` if you use `redis` 6, whose default protocol needs Redis 6.

> Redis can lose jobs unless it is configured to keep them: enable persistence (AOF) and set `maxmemory-policy` to `noeviction`. Do not share an instance that is used as a cache. If losing a job is not acceptable, prefer Postgres.

### Memory

`new MemoryJobStore()` is for development and tests: jobs are lost when the process stops.

You can write your own store by implementing the `JobStore` interface.

## Guarantees

| Subject         | What to expect                                                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivery        | At least once. A job that did its work runs again if the worker dies before recording it                                                                       |
| Two workers     | One at a time holds a job. A worker cut off from the store for longer than `lease` can still finish its attempt while another starts the next                  |
| Crash           | The job is taken over after `lease`, and the steps saved by `ctx.once` are not repeated                                                                        |
| Store down      | `work` waits and continues once it is back. `enqueue` and `drain` throw                                                                                        |
| Order           | The oldest due jobs start first, but several run together and retries come back later. Do not rely on the order: let a job add the next one with `ctx.enqueue` |
| Same key        | One job per name and `idempotencyKey`, even when added at the same time, until the key expires (1 day once completed, 30 days once dead)                       |
| Cancellation    | `jobs.remove(id)` deletes a job that is not running. A running job cannot be cancelled from outside                                                            |
| `worker.stop()` | Takes no new job, waits for the running ones, then queues again those that are not finished                                                                    |

Tests in CI kill workers in the middle of jobs, and cut the connection to Redis and Postgres, to check this.

## Timeouts and lost workers

- **Timeout**: an attempt that lasts more than `timeout` (5 minutes by default) fails and is retried. JavaScript cannot stop a function from outside: pass `ctx.signal` to `fetch` and to other calls that accept it, otherwise the old attempt continues in the background.
- **Lost worker**: workers renew a lease on their jobs while they run. If one is killed, its jobs are taken by another after 30 seconds (`lease`). This uses up an attempt, so a job that crashes its worker every time ends up in the dead-letter queue.

A handler that blocks the event loop for longer than the lease cannot renew it, and its job may start elsewhere. Increase `lease` in that case.

Always give `defineJob` the same `name` for the same job. A worker only takes the jobs it knows, so during a deployment the old version leaves new kinds of jobs alone.

## Monitoring

```ts
createJobs({
  store,
  jobs: [sendInvoice],
  onEvent: (event) => {
    if (event.type === "dead") alertTeam(event.job.name, event.error);
  },
});

await jobs.count(); // { queued: 12, running: 3, completed: 840, dead: 1 }
```

Events: `enqueued`, `deduplicated`, `started`, `completed`, `retrying`, `dead`, `interrupted` (the worker stopped) and `lost` (another worker took over).

With [`@nx-safe-suite/observability`](../observability), jobs get logs, traces and metrics, and keep the correlation ID of the request that created them:

```ts
createJobs({
  store,
  jobs: [sendInvoice],
  metadata: () => ({ correlationId: obs.ids().correlationId }),
  wrap: (job, run) =>
    obs.operation(job.name, run, { correlationId: job.metadata.correlationId as string }),
});
```

Each failed attempt is then reported, including those that succeed later.

## Testing

`drain` runs what is due and returns, so tests need no waiting:

```ts
const jobs = createJobs({ store: new MemoryJobStore(), jobs: [sendInvoice] });

await jobs.enqueue(sendInvoice, { orderId: "1" });
expect(await jobs.drain()).toEqual({ completed: 1, retried: 0, dead: 0 });
```

## Options

`createJobs`:

| Option                | Default          | Description                                                         |
| --------------------- | ---------------- | ------------------------------------------------------------------- |
| `store`               | required         | See [Stores](#stores)                                               |
| `jobs`                | required         | Every job that can be added and run                                 |
| `concurrency`         | `5`              | Jobs run at the same time by each worker                            |
| `lease`               | `"30s"`          | Time after which the jobs of a lost worker are taken over           |
| `retention.completed` | `"1d"`           | How long completed jobs and their idempotency keys are kept         |
| `retention.dead`      | `"30d"`          | Same for dead jobs                                                  |
| `metadata`            | none             | Function returning metadata to add to every job                     |
| `wrap`                | none             | Runs around each attempt                                            |
| `onEvent`             | prints dead jobs | See [Monitoring](#monitoring)                                       |
| `onError`             | `console.error`  | Problems with the store or the callbacks, not failures of your jobs |

Durations are milliseconds or strings such as `"500ms"`, `"30s"`, `"5m"`, `"2h"` and `"7d"`.

## License

MIT

import type { Job, JobContext, JobSchema } from "./define";
import { toMs } from "./duration";
import type { Duration } from "./duration";
import {
  InvalidPayloadError,
  isPermanent,
  JobTimeoutError,
  LeaseLostError,
  PermanentError,
  retryDelayOf,
  WorkerStoppedError,
} from "./errors";
import type { JobFailure, JobRecord, JobState, JobStore, JobUpdate, ListOptions } from "./store";

const MAX_FAILURES = 10;
const MAX_MESSAGE_LENGTH = 1_000;
const PURGE_INTERVAL_MS = 3_600_000;

export interface EnqueueOptions<Tx = never> {
  /**
   * Jobs of the same name with the same key are created once. The existing one is
   * returned until it expires, see `retention`.
   */
  idempotencyKey?: string;
  /** Wait before the first attempt. */
  delay?: Duration;
  /** Or the date of the first attempt. */
  runAt?: Date;
  /** Kept with the job and given to the handler. */
  metadata?: Record<string, unknown>;
  /** Adds the job in this database transaction. Postgres only. */
  tx?: Tx;
}

/** The payload is optional when the job has none. */
export type EnqueueArgs<Input, Tx = never> = [Input] extends [void]
  ? [payload?: undefined, options?: EnqueueOptions<Tx>]
  : [payload: Input, options?: EnqueueOptions<Tx>];

export interface EnqueueResult {
  id: string;
  /** False if a job with this idempotency key already existed. */
  created: boolean;
  state: JobState;
}

export type JobEvent =
  | { type: "enqueued" | "deduplicated" | "started"; job: JobRecord }
  | { type: "completed"; job: JobRecord; durationMs: number }
  /** The attempt failed; another one follows after `delayMs`. */
  | { type: "retrying"; job: JobRecord; durationMs: number; error: unknown; delayMs: number }
  /** The job failed for good and is in the dead-letter queue. */
  | { type: "dead"; job: JobRecord; durationMs: number; error: unknown }
  /** The worker stopped: the job is queued again and keeps its attempts. */
  | { type: "interrupted"; job: JobRecord; durationMs: number }
  /** Another worker took the job over: the result of this attempt is ignored. */
  | { type: "lost"; job: JobRecord; durationMs: number };

export interface JobsOptions<Tx = never> {
  store: JobStore<Tx>;
  /** Every job that can be enqueued and run. */
  jobs: ReadonlyArray<Job<any, any>>;
  /** Jobs run at the same time by `work` and `drain`. Defaults to `5`. */
  concurrency?: number;
  /**
   * If a worker disappears, its jobs are picked up by another one after this time.
   * Workers renew it while they run. Defaults to `"30s"`.
   */
  lease?: Duration;
  /** How long finished jobs and their idempotency keys are kept. */
  retention?: {
    /** Defaults to `"1d"`. */
    completed?: Duration;
    /** Defaults to `"30d"`. */
    dead?: Duration;
  };
  /** Metadata added to every job, e.g. `() => ({ correlationId })`. */
  metadata?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Runs around each attempt. Must call `run` once and let its errors through. */
  wrap?: (job: JobRecord, run: () => Promise<void>) => Promise<unknown>;
  /** For logs and metrics. Defaults to printing dead jobs with `console.error`. */
  onEvent?: (event: JobEvent) => unknown;
  /** Problems with the store or with the callbacks. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
}

export interface DrainOptions {
  concurrency?: number;
  /** Stop after this number of jobs. */
  limit?: number;
  /** Do not start new jobs after this time. Those already started are awaited. */
  maxDuration?: Duration;
}

export interface DrainResult {
  completed: number;
  retried: number;
  dead: number;
}

export interface WorkOptions {
  concurrency?: number;
  /** How often to look for jobs when there are none. Defaults to `"1s"`. */
  pollInterval?: Duration;
}

export interface Worker {
  /**
   * Stops taking jobs and waits for the running ones. After `timeout` (`"25s"` by
   * default), those left are interrupted and queued again.
   */
  stop(options?: { timeout?: Duration }): Promise<void>;
}

export interface Jobs<Tx = never> {
  /**
   * Adds a job. It runs at least once, when a worker takes it.
   *
   * @throws {InvalidPayloadError} If the payload does not match the schema.
   */
  enqueue<Input>(job: Job<Input, any>, ...args: EnqueueArgs<Input, Tx>): Promise<EnqueueResult>;
  /** Runs the jobs that are due, then returns. For cron routes, `after()` and tests. */
  drain(options?: DrainOptions): Promise<DrainResult>;
  /** Runs jobs until it is stopped. For long-running processes. */
  work(options?: WorkOptions): Worker;
  /**
   * A Route Handler that drains the queue, to be called by a scheduler with the
   * header `Authorization: Bearer <secret>`, as Vercel Cron does.
   */
  route(
    options: DrainOptions & { secret: string | undefined },
  ): (req: Request) => Promise<Response>;

  get(id: string): Promise<JobRecord | undefined>;
  list(options: ListOptions): Promise<JobRecord[]>;
  count(): Promise<Record<JobState, number>>;
  /** Deletes a job. Returns false if it does not exist or is being run. */
  remove(id: string): Promise<boolean>;

  /** Jobs that failed for good. */
  deadLetters: {
    list(options?: Omit<ListOptions, "state">): Promise<JobRecord[]>;
    /** Queues a job again with all its attempts. What `ctx.once` saved is kept. */
    retry(id: string): Promise<boolean>;
    /** Queues all of them again, or those with this name. Returns how many. */
    retryAll(options?: { name?: string }): Promise<number>;
  };
}

function describe(error: unknown): Pick<JobFailure, "name" | "message"> {
  try {
    const { name, message } =
      error instanceof Error ? error : { name: "Error", message: String(error) };
    return { name: String(name), message: String(message).slice(0, MAX_MESSAGE_LENGTH) };
  } catch {
    return { name: "Error", message: "Unknown error" };
  }
}

async function parsePayload(job: Job<any, any>, payload: unknown): Promise<unknown> {
  const schema = job.schema as JobSchema | undefined;
  if (!schema) return payload;
  const result = await schema.safeParseAsync(payload);
  if (result.success) return result.data;
  throw new InvalidPayloadError(
    job.name,
    result.error.issues.map(({ path, message }) =>
      path.length > 0 ? `${path.map(String).join(".")}: ${message}` : message,
    ),
  );
}

/** What the store will give back. Throws on what JSON cannot represent at all. */
function toJson(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value) ?? "null");
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((difference, byte, i) => difference | (byte ^ y[i]!), 0) === 0;
}

/**
 * Creates a job queue.
 *
 * @example
 * export const jobs = createJobs({
 *   store: new PostgresJobStore({ client: pool }),
 *   jobs: [sendInvoice],
 * });
 *
 * await jobs.enqueue(sendInvoice, { orderId }, { idempotencyKey: orderId });
 */
export function createJobs<Tx = never>(options: JobsOptions<Tx>): Jobs<Tx> {
  const { store, wrap = (_job, run) => run() } = options;
  const defaultConcurrency = options.concurrency ?? 5;
  const leaseMs = toMs(options.lease ?? "30s", "createJobs.lease");
  const completedMs = toMs(options.retention?.completed ?? "1d", "createJobs.retention");
  const deadMs = toMs(options.retention?.dead ?? "30d", "createJobs.retention");
  if (leaseMs === 0) throw new Error("createJobs: lease must be longer than 0.");

  const definitions = new Map<string, Job<any, any>>();
  for (const job of options.jobs) {
    if (definitions.has(job.name)) {
      throw new Error(`createJobs: two jobs are named "${job.name}".`);
    }
    definitions.set(job.name, job);
  }
  const names = [...definitions.keys()];

  /** Wakes up the workers of this process when a job is added. */
  const idle = new Set<() => void>();

  function reportError(error: unknown): void {
    try {
      if (options.onError) options.onError(error);
      else console.error("[jobs]", error);
    } catch {
      // Nowhere left to report to.
    }
  }

  async function emit(event: JobEvent): Promise<void> {
    try {
      if (options.onEvent) await options.onEvent(event);
      else if (event.type === "dead") {
        const { id, name } = event.job;
        console.error(`[jobs] "${name}" (${id}) is in the dead-letter queue.`, event.error);
      }
    } catch (error) {
      reportError(error);
    }
  }

  // -------------------------------------------------------------------------
  // Adding jobs
  // -------------------------------------------------------------------------

  async function enqueue<Input>(
    job: Job<Input, any>,
    ...[payload, enqueueOptions = {}]: EnqueueArgs<Input, Tx>
  ): Promise<EnqueueResult> {
    if (!definitions.has(job.name)) {
      throw new Error(`Job "${job.name}" is missing from the \`jobs\` of createJobs().`);
    }
    const { idempotencyKey, delay, runAt, tx } = enqueueOptions;
    if (idempotencyKey !== undefined && !/^[^\0-\x1f]{1,255}$/.test(idempotencyKey)) {
      throw new Error(`Job "${job.name}": idempotencyKey must have 1 to 255 printable characters.`);
    }
    if (runAt && Number.isNaN(runAt.getTime())) {
      throw new Error(`Job "${job.name}": runAt is not a valid date.`);
    }
    // Checked as the worker will see it, e.g. with dates turned into strings.
    const json = toJson(payload);
    await parsePayload(job, json);

    const metadata = { ...(await options.metadata?.()), ...enqueueOptions.metadata };
    const delayMs = runAt
      ? Math.max(0, runAt.getTime() - Date.now())
      : toMs(delay ?? 0, `Job "${job.name}": delay`);
    const { job: record, created } = await store.insert(
      {
        id: crypto.randomUUID(),
        name: job.name,
        payload: json,
        metadata: toJson(metadata) as Record<string, unknown>,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        delayMs,
      },
      tx,
    );
    await emit({ type: created ? "enqueued" : "deduplicated", job: record });
    for (const wake of idle) wake();
    return { id: record.id, created, state: record.state };
  }

  // -------------------------------------------------------------------------
  // Running jobs
  // -------------------------------------------------------------------------

  type Outcome = "completed" | "retried" | "dead" | "interrupted" | "lost";

  /** Never throws. */
  async function execute(record: JobRecord, token: string, stop: AbortSignal): Promise<Outcome> {
    const job = definitions.get(record.name)!;
    const started = Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    const abort = (reason: Error) => controller.abort(reason);
    const update = (changes: JobUpdate) => store.update(record.id, token, changes);

    // Handlers may ignore the signal, so do not wait for them once it is aborted.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error));
    });
    aborted.catch(() => {});

    const onStop = () => abort(new WorkerStoppedError("The worker is stopping."));
    if (stop.aborted) onStop();
    else stop.addEventListener("abort", onStop);

    const lost = () => abort(new LeaseLostError(`Job ${record.id} was taken over.`));
    let renewedAt = started;
    const heartbeat = setInterval(() => {
      const sentAt = Date.now();
      update({ state: "running", delayMs: leaseMs }).then(
        (owned) => {
          if (owned) renewedAt = sentAt;
          else lost();
        },
        (error: unknown) => {
          reportError(error);
          if (Date.now() - renewedAt >= leaseMs) lost();
        },
      );
    }, leaseMs / 3);
    const timeout = setTimeout(
      () => abort(new JobTimeoutError(`Job "${job.name}" exceeded ${job.timeoutMs} ms.`)),
      job.timeoutMs,
    );
    const stopTimers = () => {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      stop.removeEventListener("abort", onStop);
    };

    /** The last write: worth a few tries, or a finished job would run again. */
    async function finish(changes: JobUpdate): Promise<boolean> {
      stopTimers();
      for (let attempt = 1; ; attempt++) {
        try {
          return await update(changes);
        } catch (error) {
          reportError(error);
          if (attempt === 3) return false;
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
      }
    }

    try {
      if (record.attempts > job.maxAttempts) {
        // Each attempt ended without a result, e.g. it exhausts the memory.
        record.attempts = job.maxAttempts;
        throw new PermanentError("The worker disappeared during the last attempt.");
      }
      signal.throwIfAborted();
      await emit({ type: "started", job: record });
      const ctx = createContext(record, job, signal, update, lost);
      const running = wrap(record, async () => {
        let payload: unknown;
        try {
          payload = await parsePayload(job, record.payload);
        } catch (error) {
          throw error instanceof InvalidPayloadError
            ? new PermanentError(error.message, { cause: error })
            : error;
        }
        await job.handler(payload, ctx);
      });
      await Promise.race([running, aborted]);
      signal.throwIfAborted();
    } catch (thrown) {
      stopTimers();
      // Handlers often throw something of their own once the signal is aborted.
      return await settleFailure(signal.aborted ? signal.reason : thrown);
    }

    const owned = await finish({ state: "completed", retentionMs: completedMs });
    const done: JobRecord = { ...record, state: "completed" };
    const durationMs = Date.now() - started;
    await emit({ type: owned ? "completed" : "lost", job: done, durationMs });
    return owned ? "completed" : "lost";

    async function settleFailure(error: unknown): Promise<Outcome> {
      const durationMs = Date.now() - started;
      if (error instanceof LeaseLostError) {
        await emit({ type: "lost", job: record, durationMs });
        return "lost";
      }
      if (error instanceof WorkerStoppedError) {
        const attempts = record.attempts - 1;
        const requeued = await finish({ state: "queued", delayMs: 0, attempts });
        const interrupted: JobRecord = { ...record, state: "queued", attempts };
        await emit({ type: requeued ? "interrupted" : "lost", job: interrupted, durationMs });
        return requeued ? "interrupted" : "lost";
      }

      const { attempts } = record;
      const failure = { at: new Date().toISOString(), attempt: attempts, ...describe(error) };
      const errors = [...record.errors, failure].slice(-MAX_FAILURES);
      let dead = isPermanent(error) || attempts >= job.maxAttempts;
      let delayMs = 0;
      if (!dead) {
        try {
          const chosen = retryDelayOf(error);
          delayMs =
            chosen === undefined
              ? job.delayAfter(attempts, error)
              : toMs(chosen, "RetryLaterError.delay");
        } catch (backoffError) {
          reportError(backoffError);
          dead = true;
        }
      }
      const state = dead ? "dead" : "queued";
      const saved = await finish({
        state,
        attempts,
        errors,
        ...(dead ? { retentionMs: deadMs } : { delayMs }),
      });
      const failed: JobRecord = { ...record, state, errors };
      if (!saved) await emit({ type: "lost", job: failed, durationMs });
      else if (dead) await emit({ type: "dead", job: failed, durationMs, error });
      else await emit({ type: "retrying", job: failed, durationMs, error, delayMs });
      return !saved ? "lost" : dead ? "dead" : "retried";
    }
  }

  function createContext(
    record: JobRecord,
    job: Job<any, any>,
    signal: AbortSignal,
    update: (changes: JobUpdate) => Promise<boolean>,
    lost: () => void,
  ): JobContext {
    const saved = new Map(Object.entries(record.checkpoints));
    const pending = new Map<string, Promise<unknown>>();
    let writes: Promise<unknown> = Promise.resolve();

    /** One at a time: each write contains all the results so far. */
    function save(): Promise<void> {
      const write = writes.then(async () => {
        const owned = await update({ state: "running", checkpoints: Object.fromEntries(saved) });
        if (!owned) lost();
        signal.throwIfAborted();
      });
      writes = write.catch(() => {});
      return write;
    }

    async function run(key: string, fn: () => unknown): Promise<unknown> {
      signal.throwIfAborted();
      const result = toJson(await fn());
      saved.set(key, result);
      await save();
      return result;
    }

    return {
      id: record.id,
      name: record.name,
      attempt: record.attempts,
      maxAttempts: job.maxAttempts,
      metadata: record.metadata,
      signal,
      async once<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
        const current = pending.get(key);
        if (current) return current as Promise<T>;
        if (saved.has(key)) return saved.get(key) as T;
        const running = run(key, fn).finally(() => pending.delete(key));
        pending.set(key, running);
        return running as Promise<T>;
      },
      enqueue: enqueue as JobContext["enqueue"],
    };
  }

  interface Loop {
    concurrency: number;
    limit?: number;
    /** Stop taking jobs. */
    closed: () => boolean;
    /** Interrupt the running ones. */
    stop: AbortSignal;
    onOutcome?: (outcome: Outcome) => void;
    /** Called when no job is due. Returns false to finish. */
    onIdle: (active: Set<Promise<void>>) => Promise<boolean>;
    /** Called when the store fails. Throws to finish. */
    onStoreError: (error: unknown) => Promise<void>;
  }

  async function loop(settings: Loop): Promise<void> {
    const { concurrency, limit = Infinity, closed, stop } = settings;
    const active = new Set<Promise<void>>();
    let taken = 0;
    try {
      while (!closed() && taken < limit) {
        const free = Math.min(concurrency - active.size, limit - taken);
        if (free === 0) {
          await Promise.race(active);
          continue;
        }
        const token = crypto.randomUUID();
        let records: JobRecord[];
        try {
          records = await store.claim(names, free, leaseMs, token);
        } catch (error) {
          await settings.onStoreError(error);
          continue;
        }
        taken += records.length;
        for (const record of records) {
          const running = execute(record, token, stop).then((outcome) => {
            settings.onOutcome?.(outcome);
            active.delete(running);
          });
          active.add(running);
        }
        if (records.length === 0 && !(await settings.onIdle(active))) break;
      }
    } finally {
      await Promise.all(active);
    }
  }

  function checkConcurrency(concurrency: number): number {
    if (Number.isInteger(concurrency) && concurrency >= 1) return concurrency;
    throw new Error("createJobs: concurrency must be a whole number of at least 1.");
  }
  checkConcurrency(defaultConcurrency);

  async function drain(drainOptions: DrainOptions = {}): Promise<DrainResult> {
    const { concurrency = defaultConcurrency, limit, maxDuration } = drainOptions;
    const deadline =
      maxDuration === undefined ? Infinity : Date.now() + toMs(maxDuration, "drain.maxDuration");
    const result: DrainResult = { completed: 0, retried: 0, dead: 0 };
    await loop({
      concurrency: checkConcurrency(concurrency),
      limit,
      closed: () => Date.now() >= deadline,
      stop: new AbortController().signal,
      onOutcome: (outcome) => {
        if (outcome in result) result[outcome as keyof DrainResult]++;
      },
      // A running job may add others.
      onIdle: async (active) => {
        if (active.size === 0) return false;
        await Promise.race(active);
        return true;
      },
      onStoreError: (error) => Promise.reject(error),
    });
    if (Date.now() < deadline) await store.purge().catch(reportError);
    return result;
  }

  function work(workOptions: WorkOptions = {}): Worker {
    const concurrency = checkConcurrency(workOptions.concurrency ?? defaultConcurrency);
    const pollMs = toMs(workOptions.pollInterval ?? "1s", "work.pollInterval");
    const interrupt = new AbortController();
    let closed = false;
    let failures = 0;
    let purgedAt = 0;
    let wakeUp = () => {};

    const sleep = (delayMs: number) =>
      new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          idle.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, delayMs);
        wakeUp = wake;
        idle.add(wake);
        if (closed) wake();
      });

    const finished = loop({
      concurrency,
      closed: () => closed,
      stop: interrupt.signal,
      async onIdle() {
        failures = 0;
        if (Date.now() - purgedAt >= PURGE_INTERVAL_MS) {
          purgedAt = Date.now();
          await store.purge().catch(reportError);
        }
        await sleep(pollMs);
        return true;
      },
      async onStoreError(error) {
        reportError(error);
        await sleep(Math.min(30_000, Math.max(100, pollMs) * 2 ** Math.min(failures++, 10)));
      },
    });

    return {
      async stop({ timeout = "25s" } = {}) {
        const timeoutMs = toMs(timeout, "stop.timeout");
        closed = true;
        wakeUp();
        const timer = setTimeout(() => interrupt.abort(), timeoutMs);
        await finished;
        clearTimeout(timer);
      },
    };
  }

  function route({ secret, ...drainOptions }: DrainOptions & { secret: string | undefined }) {
    return async (req: Request): Promise<Response> => {
      if (!secret) {
        reportError(new Error("jobs.route: `secret` is empty, so every request is refused."));
        return Response.json({ error: "Not configured" }, { status: 500 });
      }
      const header = req.headers.get("authorization") ?? "";
      if (!(await sameSecret(header, `Bearer ${secret}`))) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      try {
        return Response.json(await drain(drainOptions));
      } catch (error) {
        reportError(error);
        return Response.json({ error: "The queue is unavailable" }, { status: 503 });
      }
    };
  }

  return {
    enqueue,
    drain,
    work,
    route,
    get: (id) => store.get(id),
    list: (listOptions) => store.list(listOptions),
    count: () => store.count(),
    remove: (id) => store.remove(id),
    deadLetters: {
      list: (listOptions = {}) => store.list({ ...listOptions, state: "dead" }),
      async retry(id) {
        const queued = await store.retry(id);
        for (const wake of idle) wake();
        return queued;
      },
      async retryAll({ name } = {}) {
        // Listed first: a job that dies again meanwhile must not be retried forever.
        const ids: string[] = [];
        for (;;) {
          const page = await store.list({ state: "dead", name, limit: 100, offset: ids.length });
          ids.push(...page.map((job) => job.id));
          if (page.length < 100) break;
        }
        let queued = 0;
        for (const id of ids) if (await store.retry(id)) queued++;
        for (const wake of idle) wake();
        return queued;
      },
    },
  };
}

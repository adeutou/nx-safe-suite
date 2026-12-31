import { toMs } from "./duration";
import type { Duration } from "./duration";
import type { EnqueueArgs, EnqueueResult } from "./enqueue";

/** A Zod 3 or 4 schema, or anything with the same shape. */
export interface JobSchema<Output = unknown, Input = unknown> {
  readonly _output: Output;
  readonly _input: Input;
  safeParseAsync(value: unknown): Promise<
    | { success: true; data: Output }
    | {
        success: false;
        error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
      }
  >;
}

export interface BackoffOptions {
  /** Wait after the first failure. Defaults to `"5s"`. */
  initial?: Duration;
  /** Multiplies the wait after each failure. Defaults to `2`; `1` keeps it constant. */
  factor?: number;
  /** Longest wait. Defaults to `"1h"`. */
  max?: Duration;
  /**
   * Picks a random wait between half of the computed one and all of it, so that
   * jobs that failed together do not all come back together. Defaults to `true`.
   */
  jitter?: boolean;
}

/** Computes the wait from the number of the attempt that failed, starting at 1. */
export type Backoff = BackoffOptions | ((attempt: number, error: unknown) => Duration);

export interface JobContext {
  /**
   * Stays the same across attempts. Give it to services that support
   * idempotency keys.
   */
  id: string;
  name: string;
  /** Starts at 1. */
  attempt: number;
  maxAttempts: number;
  metadata: Record<string, unknown>;
  /** Aborted when the job times out, is taken over, or when the worker stops. */
  signal: AbortSignal;
  /**
   * Runs `fn` and saves its result, so that later attempts get it back instead of
   * running it again. The result must be JSON. If the process stops after `fn` but
   * before the result is saved, `fn` does run again.
   *
   * @param key Unique within the job.
   */
  once<T>(key: string, fn: () => T | Promise<T>): Promise<T>;
  /** Same as `jobs.enqueue()`, without a circular import. */
  enqueue<Input>(job: Job<Input, any>, ...args: EnqueueArgs<Input>): Promise<EnqueueResult>;
}

export interface JobOptions {
  /** Identifies the job in the store: do not change it while jobs are waiting. */
  name: string;
  /** Including the first. Defaults to `5`. */
  maxAttempts?: number;
  backoff?: Backoff;
  /** Longest duration of one attempt. Defaults to `"5m"`. */
  timeout?: Duration;
}

export interface Job<Input = unknown, Output = Input> {
  readonly name: string;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly schema?: JobSchema<Output, Input>;
  readonly handler: (payload: Output, ctx: JobContext) => unknown;
  /** Milliseconds to wait after an attempt failed. */
  readonly delayAfter: (attempt: number, error: unknown) => number;
}

/**
 * Defines a job. With a `schema`, payloads are checked when they are enqueued and
 * again before they are handled, since the code may have changed in between.
 *
 * @example
 * export const sendInvoice = defineJob({
 *   name: "invoice.send",
 *   schema: z.object({ orderId: z.string() }),
 *   handler: async ({ orderId }, ctx) => {
 *     const url = await ctx.once("pdf", () => uploadInvoice(orderId));
 *     await sendEmail(url, { idempotencyKey: ctx.id });
 *   },
 * });
 */
export function defineJob<Schema extends JobSchema<any, any>>(
  options: JobOptions & {
    schema: Schema;
    handler: (payload: Schema["_output"], ctx: JobContext) => unknown;
  },
): Job<Schema["_input"], Schema["_output"]>;
export function defineJob<Payload = void>(
  options: JobOptions & { handler: (payload: Payload, ctx: JobContext) => unknown },
): Job<Payload>;
export function defineJob(
  options: JobOptions & {
    schema?: JobSchema<any, any>;
    handler: (payload: any, ctx: JobContext) => unknown;
  },
): Job<any, any> {
  const { name, maxAttempts = 5, schema, handler } = options;
  if (!name) throw new Error("defineJob: a name is required.");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`defineJob("${name}"): maxAttempts must be a whole number of at least 1.`);
  }
  return {
    name,
    maxAttempts,
    schema,
    handler,
    // Timers overflow above this value and would fire at once.
    timeoutMs: Math.min(2 ** 31 - 1, toMs(options.timeout ?? "5m", `defineJob("${name}").timeout`)),
    delayAfter: createBackoff(options.backoff ?? {}, name),
  };
}

function createBackoff(backoff: Backoff, name: string): Job["delayAfter"] {
  const label = `defineJob("${name}").backoff`;
  if (typeof backoff === "function") {
    return (attempt, error) => toMs(backoff(attempt, error), label);
  }
  const { factor = 2, jitter = true } = backoff;
  const initial = toMs(backoff.initial ?? "5s", label);
  const max = toMs(backoff.max ?? "1h", label);
  if (!(factor >= 1)) throw new Error(`${label}: factor must be at least 1.`);
  return (attempt) => {
    const delay = Math.min(max, initial * factor ** (attempt - 1));
    return jitter ? delay * (0.5 + Math.random() / 2) : delay;
  };
}

import type { Duration } from "./duration";

/** `Symbol.for`, so that errors are recognised across bundled copies of this module. */
const KIND = Symbol.for("@nx-safe-suite/jobs/error");

type Kind = "permanent" | "retry-later";

/**
 * Throw it from a handler when trying again cannot help. The job goes straight
 * to the dead-letter queue.
 */
export class PermanentError extends Error {
  override name = "PermanentError";
  get [KIND](): Kind {
    return "permanent";
  }
}

/**
 * Throw it from a handler to choose when to try again, e.g. from a
 * `Retry-After` header. It still counts as an attempt.
 */
export class RetryLaterError extends Error {
  override name = "RetryLaterError";
  get [KIND](): Kind {
    return "retry-later";
  }

  constructor(
    message: string,
    readonly delay: Duration,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The payload given to `enqueue` does not match the schema of the job. */
export class InvalidPayloadError extends Error {
  override name = "InvalidPayloadError";

  constructor(
    jobName: string,
    /** What is wrong, and where. */
    readonly issues: string[],
  ) {
    super(`Invalid payload for job "${jobName}": ${issues.join("; ")}`);
  }
}

/** Reason of `ctx.signal` when a job runs for too long. */
export class JobTimeoutError extends Error {
  override name = "JobTimeoutError";
}

/** Reason of `ctx.signal` when another worker took the job over. */
export class LeaseLostError extends Error {
  override name = "LeaseLostError";
}

/** Reason of `ctx.signal` when the worker stops before the job is finished. */
export class WorkerStoppedError extends Error {
  override name = "WorkerStoppedError";
}

function kindOf(error: unknown): Kind | undefined {
  return error !== null && typeof error === "object"
    ? (error as { [KIND]?: Kind })[KIND]
    : undefined;
}

export function isPermanent(error: unknown): boolean {
  return kindOf(error) === "permanent";
}

export function retryDelayOf(error: unknown): Duration | undefined {
  return kindOf(error) === "retry-later" ? (error as RetryLaterError).delay : undefined;
}

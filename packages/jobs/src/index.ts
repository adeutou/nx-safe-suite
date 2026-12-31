/**
 * @nx-safe-suite/jobs
 * Background jobs for Next.js: retries, exponential backoff, dead-letter queue
 * and idempotency.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createJobs } from "./jobs";
export { defineJob } from "./define";
export { MemoryJobStore } from "./memory";
export { fromPrisma, PostgresJobStore, postgresSchema } from "./postgres";
export { fromIoredis, fromNodeRedis, RedisJobStore } from "./redis";
export {
  InvalidPayloadError,
  JobTimeoutError,
  LeaseLostError,
  PermanentError,
  RetryLaterError,
  WorkerStoppedError,
} from "./errors";

export type {
  DrainOptions,
  DrainResult,
  JobEvent,
  Jobs,
  JobsOptions,
  Worker,
  WorkOptions,
} from "./jobs";
export type { Backoff, BackoffOptions, Job, JobContext, JobOptions, JobSchema } from "./define";
export type { Duration } from "./duration";
export type { EnqueueArgs, EnqueueOptions, EnqueueResult } from "./enqueue";
export type { PostgresClient, PostgresJobStoreOptions } from "./postgres";
export type { RedisJobStoreOptions, RedisScriptClient } from "./redis";
export type {
  JobFailure,
  JobRecord,
  JobState,
  JobStore,
  JobUpdate,
  ListOptions,
  NewJob,
} from "./store";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

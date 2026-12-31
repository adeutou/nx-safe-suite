/** `running` jobs whose worker disappeared are picked up again when their lease ends. */
export type JobState = "queued" | "running" | "completed" | "dead";

export interface JobFailure {
  /** ISO 8601. */
  at: string;
  attempt: number;
  name: string;
  message: string;
}

/** A job as stored. Everything in it is JSON. */
export interface JobRecord {
  id: string;
  name: string;
  state: JobState;
  payload: unknown;
  metadata: Record<string, unknown>;
  idempotencyKey?: string;
  /** Attempts started so far. */
  attempts: number;
  /** The latest failures, oldest first. */
  errors: JobFailure[];
  /** Results saved by `ctx.once()`. */
  checkpoints: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  /** When it can next be claimed. While running, when the lease ends. */
  availableAt: number;
  /** When a finished job is forgotten, along with its idempotency key. */
  expiresAt?: number;
}

export type NewJob = Pick<JobRecord, "id" | "name" | "payload" | "metadata" | "idempotencyKey"> & {
  delayMs: number;
};

/** Omitted fields are left as they are. */
export interface JobUpdate {
  state: JobState;
  /** Queued: wait before the next attempt. Running: length of the renewed lease. */
  delayMs?: number;
  /** Completed or dead: how long to remember the job. */
  retentionMs?: number;
  attempts?: number;
  errors?: JobFailure[];
  checkpoints?: Record<string, unknown>;
}

export interface ListOptions {
  state: JobState;
  name?: string;
  /** Defaults to 50. */
  limit?: number;
  offset?: number;
}

/**
 * Where jobs are kept. Every method must be atomic. Durations are relative, so
 * that servers whose clocks differ agree: the store's clock is the reference.
 *
 * `Tx` is what `enqueue` accepts to take part in a database transaction.
 */
export interface JobStore<Tx = never> {
  /**
   * Adds a job, unless one with the same name and idempotency key exists and
   * has not expired: that one is returned instead.
   */
  insert(job: NewJob, tx?: Tx): Promise<{ job: JobRecord; created: boolean }>;
  /**
   * Takes jobs that are due, oldest first, including running ones whose lease
   * has ended. Increments `attempts`. Two workers never get the same job.
   */
  claim(names: string[], limit: number, leaseMs: number, token: string): Promise<JobRecord[]>;
  /** Changes a running job. Returns false if `token` no longer owns it. */
  update(id: string, token: string, update: JobUpdate): Promise<boolean>;
  get(id: string): Promise<JobRecord | undefined>;
  /** Most recent first. */
  list(options: ListOptions): Promise<JobRecord[]>;
  count(): Promise<Record<JobState, number>>;
  /** Queues a dead job again with all its attempts. Returns false if it is not dead. */
  retry(id: string): Promise<boolean>;
  /** Deletes a job. Returns false if it does not exist or is being run. */
  remove(id: string): Promise<boolean>;
  /** Deletes expired jobs. */
  purge(): Promise<void>;
}

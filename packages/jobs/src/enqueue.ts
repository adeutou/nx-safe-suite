import type { Duration } from "./duration";
import type { JobState } from "./store";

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

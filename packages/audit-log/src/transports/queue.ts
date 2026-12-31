import type { AuditEntry, AuditTransport } from "../types";

export interface QueueTransportOptions {
  /** The transport that actually writes the entries. */
  transport: AuditTransport;
  /** Entries written per batch. Defaults to `50`. */
  batchSize?: number;
  /** Longest time an entry waits before being written. Defaults to `1000`. */
  flushIntervalMs?: number;
  /**
   * Entries held in memory, being written included. Beyond that, `send`
   * rejects: the logger reports it instead of losing the entry unnoticed.
   * Defaults to `10000`.
   */
  maxQueueSize?: number;
  /** Attempts per entry, the first one included. Defaults to `3`. */
  maxAttempts?: number;
  /** Delay before the first retry, doubled each time. Defaults to `500`. */
  retryDelayMs?: number;
  /**
   * Keeps a serverless function alive until the entries are written. Pass
   * `after` from `next/server`, or `waitUntil` from your platform. Entries are
   * then written right after being queued rather than at the next interval.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Called with the entries given up on, e.g. to save them elsewhere.
   * Defaults to writing their IDs to `console.error`.
   */
  onError?: (error: unknown, entries: readonly AuditEntry[]) => void;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`QueueTransport: ${name} must be a positive integer.`);
  }
  return value;
}

function reportToConsole(error: unknown, entries: readonly AuditEntry[]): void {
  const reason = error instanceof Error ? error.message : String(error);
  const ids = entries.map((entry) => entry.id).join(", ");
  console.error(`[audit-log] ${entries.length} audit entries lost (${ids}): ${reason}`);
}

function isRetryable(error: unknown): boolean {
  return (error as { retryable?: unknown } | null | undefined)?.retryable !== false;
}

/**
 * Makes another transport asynchronous: `send` only queues the entry, which is
 * written in the background, batch after batch and with retries.
 *
 * The queue lives in memory. Entries not yet written are lost if the process is
 * killed, so call `audit.close()` on shutdown, and `audit.flush()` or
 * `waitUntil` on serverless platforms. Await the bare transport for events
 * that must be stored before the action is confirmed.
 *
 * Delivery is at least once: use the entry `id` to ignore duplicates.
 *
 * @example
 * new QueueTransport({ transport: new HttpTransport({ url }), waitUntil: after })
 */
export class QueueTransport implements AuditTransport {
  private readonly transport: AuditTransport;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly waitUntil: QueueTransportOptions["waitUntil"];
  private readonly onError: NonNullable<QueueTransportOptions["onError"]>;
  readonly purgeExpired?: (now: Date) => Promise<number>;

  private queue: AuditEntry[] = [];
  private writing = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draining: Promise<void> | undefined;

  constructor(opts: QueueTransportOptions) {
    const { transport } = opts;
    this.transport = transport;
    this.batchSize = positiveInteger(opts.batchSize ?? 50, "batchSize");
    this.maxQueueSize = positiveInteger(opts.maxQueueSize ?? 10_000, "maxQueueSize");
    this.maxAttempts = positiveInteger(opts.maxAttempts ?? 3, "maxAttempts");
    this.flushIntervalMs = opts.flushIntervalMs ?? 1000;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.waitUntil = opts.waitUntil;
    this.onError = opts.onError ?? reportToConsole;
    if (transport.purgeExpired) {
      this.purgeExpired = async (now) => (await transport.purgeExpired?.(now)) ?? 0;
    }
  }

  async send(entry: AuditEntry): Promise<void> {
    if (this.closed) throw new Error("Audit queue is closed");
    if (this.queue.length + this.writing >= this.maxQueueSize) {
      throw new Error(`Audit queue is full (${this.maxQueueSize} entries)`);
    }
    this.queue.push(entry);

    if (this.waitUntil) {
      const drained = this.drain();
      try {
        this.waitUntil(drained);
      } catch {
        // Outside of a request: the write has started anyway.
      }
    } else if (this.queue.length >= this.batchSize) {
      void this.drain();
    } else {
      // Deliberately not unref'd: a script must not exit before writing.
      this.timer ??= setTimeout(() => void this.drain(), this.flushIntervalMs);
    }
  }

  async flush(): Promise<void> {
    await this.drain();
    await this.transport.flush?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.drain();
    if (this.transport.close) await this.transport.close();
    else await this.transport.flush?.();
  }

  /** Writes until the queue is empty. Concurrent calls share the same run. */
  private drain(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.draining ??= this.writeAll();
    return this.draining;
  }

  private async writeAll(): Promise<void> {
    // Lets entries logged in the same tick share a batch.
    await Promise.resolve();
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      this.writing = batch.length;
      await this.writeBatch(batch);
      this.writing = 0;
    }
    // In the same tick as the last check: an entry queued any later must start
    // a new run instead of joining this finished one.
    this.draining = undefined;
  }

  private async writeBatch(batch: AuditEntry[]): Promise<void> {
    let remaining = batch;
    for (let attempt = 1; ; attempt++) {
      const failures = await this.attempt(remaining);
      const last = attempt >= this.maxAttempts;
      const lost = failures.filter(({ error }) => last || !isRetryable(error));
      if (lost.length > 0) {
        try {
          this.onError(
            lost[0]?.error,
            lost.map(({ entry }) => entry),
          );
        } catch {
          // A faulty error handler must not stop the queue.
        }
      }
      remaining = failures.filter((failure) => !lost.includes(failure)).map(({ entry }) => entry);
      if (remaining.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
    }
  }

  private async attempt(
    entries: AuditEntry[],
  ): Promise<Array<{ entry: AuditEntry; error: unknown }>> {
    if (this.transport.sendBatch) {
      try {
        await this.transport.sendBatch(entries);
        return [];
      } catch (error) {
        return entries.map((entry) => ({ entry, error }));
      }
    }
    const results = await Promise.allSettled(
      entries.map(async (entry) => this.transport.send(entry)),
    );
    return results.flatMap((result, index) =>
      result.status === "rejected"
        ? [{ entry: entries[index]!, error: result.reason as unknown }]
        : [],
    );
  }
}

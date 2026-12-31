import type { JobRecord, JobState, JobStore, JobUpdate, ListOptions, NewJob } from "./store";

type Entry = JobRecord & { token?: string };

/** Through JSON, to behave like the stores used in production. */
function copy(entry: Entry): JobRecord {
  const { token: _token, ...record } = entry;
  return JSON.parse(JSON.stringify(record)) as JobRecord;
}

/**
 * Keeps jobs in the memory of the process: they are lost when it stops, and not
 * shared between servers. For development and tests.
 */
export class MemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, Entry>();

  async insert(job: NewJob): Promise<{ job: JobRecord; created: boolean }> {
    await this.purge();
    const { delayMs, ...rest } = job;
    if (job.idempotencyKey !== undefined) {
      for (const existing of this.jobs.values()) {
        if (existing.name === job.name && existing.idempotencyKey === job.idempotencyKey) {
          return { job: copy(existing), created: false };
        }
      }
    }
    const now = Date.now();
    const entry: Entry = copy({
      ...rest,
      state: "queued",
      attempts: 0,
      errors: [],
      checkpoints: {},
      createdAt: now,
      updatedAt: now,
      availableAt: now + delayMs,
    });
    this.jobs.set(job.id, entry);
    return { job: copy(entry), created: true };
  }

  async claim(
    names: string[],
    limit: number,
    leaseMs: number,
    token: string,
  ): Promise<JobRecord[]> {
    const now = Date.now();
    return [...this.jobs.values()]
      .filter(
        (job) =>
          names.includes(job.name) &&
          (job.state === "queued" || job.state === "running") &&
          job.availableAt <= now,
      )
      .sort((a, b) => a.availableAt - b.availableAt)
      .slice(0, limit)
      .map((job) => {
        job.state = "running";
        job.token = token;
        job.attempts++;
        job.updatedAt = now;
        job.availableAt = now + leaseMs;
        return copy(job);
      });
  }

  async update(id: string, token: string, update: JobUpdate): Promise<boolean> {
    const job = this.jobs.get(id);
    if (job?.state !== "running" || job.token !== token) return false;
    const { state, delayMs, retentionMs, ...fields } = update;
    const now = Date.now();
    Object.assign(job, JSON.parse(JSON.stringify(fields)), { state, updatedAt: now });
    if (delayMs !== undefined) job.availableAt = now + delayMs;
    if (retentionMs !== undefined) job.expiresAt = now + retentionMs;
    if (state !== "running") delete job.token;
    return true;
  }

  async get(id: string): Promise<JobRecord | undefined> {
    await this.purge();
    const job = this.jobs.get(id);
    return job && copy(job);
  }

  async list({ state, name, limit = 50, offset = 0 }: ListOptions): Promise<JobRecord[]> {
    await this.purge();
    return [...this.jobs.values()]
      .filter((job) => job.state === state && (name === undefined || job.name === name))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(offset, offset + limit)
      .map(copy);
  }

  async count(): Promise<Record<JobState, number>> {
    await this.purge();
    const counts = { queued: 0, running: 0, completed: 0, dead: 0 };
    for (const job of this.jobs.values()) counts[job.state]++;
    return counts;
  }

  async retry(id: string): Promise<boolean> {
    await this.purge();
    const job = this.jobs.get(id);
    if (job?.state !== "dead") return false;
    const now = Date.now();
    Object.assign(job, { state: "queued", attempts: 0, updatedAt: now, availableAt: now });
    delete job.expiresAt;
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || (job.state === "running" && job.availableAt > Date.now())) return false;
    return this.jobs.delete(id);
  }

  async purge(): Promise<void> {
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.expiresAt !== undefined && job.expiresAt <= now) this.jobs.delete(job.id);
    }
  }
}

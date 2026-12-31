import type { WebhookStore } from "./store";

/**
 * For development and tests. Not for production: events are forgotten when the
 * process stops, and each instance of a serverless function has its own memory.
 */
export class MemoryWebhookStore implements WebhookStore {
  private readonly entries = new Map<string, { token: string | null; expiresAt: number }>();

  private get(key: string) {
    const entry = this.entries.get(key);
    return entry && entry.expiresAt > Date.now() ? entry : undefined;
  }

  async claim(key: string, token: string, leaseMs: number) {
    const entry = this.get(key);
    if (entry) return entry.token === null ? ("done" as const) : ("processing" as const);
    this.entries.set(key, { token, expiresAt: Date.now() + leaseMs });
    return "claimed" as const;
  }

  async complete(key: string, token: string, retentionMs: number): Promise<boolean> {
    const entry = this.get(key);
    if (entry && entry.token !== token) return false;
    this.entries.set(key, { token: null, expiresAt: Date.now() + retentionMs });
    return true;
  }

  async release(key: string, token: string): Promise<void> {
    if (this.get(key)?.token === token) this.entries.delete(key);
  }

  async purge(): Promise<void> {
    for (const key of this.entries.keys()) if (!this.get(key)) this.entries.delete(key);
  }
}

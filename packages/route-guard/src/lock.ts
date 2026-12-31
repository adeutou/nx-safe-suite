import type { LockStore } from "./types";

/**
 * In-memory lock store. Only protects a single process; use `RedisLockStore`
 * for multi-instance or serverless deployments.
 */
export class MemoryLockStore implements LockStore {
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();

  async acquire(key: string, token: string, ttlMs: number): Promise<boolean> {
    // No await between the read and the write: atomic within the event loop.
    const now = Date.now();
    const current = this.locks.get(key);
    if (current && now < current.expiresAt) return false;
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return true;
  }

  async release(key: string, token: string): Promise<void> {
    if (this.locks.get(key)?.token === token) this.locks.delete(key);
  }
}

const defaultLockStore = new MemoryLockStore();

export function getDefaultLockStore(): LockStore {
  return defaultLockStore;
}

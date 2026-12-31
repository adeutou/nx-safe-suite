import type { CacheEntry, CacheStore } from "./types";

export interface MemoryStoreOptions {
  /** Maximum number of entries (default 500). */
  maxSize?: number;
  /**
   * Longest time in seconds an entry stays in memory, whatever its own TTL.
   * In front of Redis, this bounds how long an instance can serve a value
   * that another instance has invalidated.
   */
  maxTtl?: number;
}

/**
 * In-memory LRU cache store (L1).
 * Entries are evicted when the cache exceeds `maxSize` or when their TTL expires.
 */
export class MemoryStore implements CacheStore {
  private readonly entries = new Map<string, { entry: CacheEntry<unknown>; dropAt: number }>();
  private readonly tagIndex = new Map<string, Set<string>>(); // tag → Set<key>
  private readonly maxSize: number;
  private readonly maxTtlMs: number;

  constructor(options: number | MemoryStoreOptions = {}) {
    const { maxSize = 500, maxTtl = Infinity } =
      typeof options === "number" ? { maxSize: options } : options;
    this.maxSize = maxSize;
    this.maxTtlMs = maxTtl * 1000;
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const stored = this.entries.get(key);
    if (!stored) return null;

    // Lazy TTL expiry
    if (Date.now() > stored.dropAt) {
      this.remove(key);
      return null;
    }

    // LRU refresh — move to end
    this.entries.delete(key);
    this.entries.set(key, stored);

    return stored.entry as CacheEntry<T>;
  }

  async set<T>(key: string, entry: CacheEntry<T>): Promise<void> {
    this.remove(key);

    // Evict oldest if at capacity
    if (this.entries.size >= this.maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.remove(oldest);
    }

    const dropAt = Math.min(entry.expiresAt ?? Infinity, Date.now() + this.maxTtlMs);
    this.entries.set(key, { entry, dropAt });
    for (const tag of entry.tags) this.index(tag, key);
  }

  async delete(key: string): Promise<void> {
    this.remove(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.tagIndex.clear();
  }

  async keysByTag(tag: string): Promise<string[]> {
    return Array.from(this.tagIndex.get(tag) ?? []);
  }

  async addTagKeys(tag: string, keys: string[]): Promise<void> {
    for (const key of keys) this.index(tag, key);
  }

  async deleteTag(tag: string): Promise<void> {
    for (const key of Array.from(this.tagIndex.get(tag) ?? [])) this.remove(key);
    this.tagIndex.delete(tag);
  }

  /** Number of entries currently in memory — useful for testing. */
  get size(): number {
    return this.entries.size;
  }

  private index(tag: string, key: string): void {
    const keys = this.tagIndex.get(tag);
    if (keys) keys.add(key);
    else this.tagIndex.set(tag, new Set([key]));
  }

  private remove(key: string): void {
    for (const tag of this.entries.get(key)?.entry.tags ?? []) {
      const keys = this.tagIndex.get(tag);
      keys?.delete(key);
      if (keys?.size === 0) this.tagIndex.delete(tag);
    }
    this.entries.delete(key);
  }
}

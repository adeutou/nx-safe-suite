import { buildKey, namespaceTag, serializeArgs, tenantTag, userTag } from "./keys";
import { Layer, withTimeout } from "./layer";
import { StampedeGuard } from "./stampede";
import type {
  Cache,
  CacheEntry,
  CacheErrorContext,
  CacheInvalidation,
  CacheMetrics,
  CachedFunction,
  CreateCacheOptions,
  InvalidationMessage,
  TagSnapshot,
  WrapOptions,
} from "./types";

type Invalidation = { type: "tag" | "key"; value: string } | { type: "clear" };

/** A read or computation in progress, which an invalidation can make obsolete. */
interface Operation {
  key: string;
  tags: string[];
  obsolete: boolean;
}

interface Found<T> {
  entry: CacheEntry<T>;
  layer: number;
}

const LOCK_POLL_MS = 50;

function isExpired(entry: CacheEntry<unknown>): boolean {
  return entry.expiresAt !== undefined && Date.now() > entry.expiresAt;
}

function emptyMetrics(layers: number): Omit<CacheMetrics, "hitRate"> {
  return {
    hits: 0,
    hitsByLayer: Array.from({ length: layers }, () => 0),
    staleHits: 0,
    misses: 0,
    coalesced: 0,
    errors: 0,
    namespaces: {},
  };
}

/**
 * Creates a multi-layer cache factory.
 *
 * @example
 * ```ts
 * import { createCache, MemoryStore, RedisStore } from "@nx-safe-suite/server-cache";
 * import Redis from "ioredis";
 *
 * const cache = createCache({
 *   layers: [new MemoryStore({ maxSize: 200, maxTtl: 30 }), new RedisStore(new Redis())],
 *   defaultTtl: 3600,
 * });
 *
 * export const getUser = cache(
 *   async (id: string) => db.user.findUnique({ where: { id } }),
 *   { namespace: "users", tags: (id) => [`user:${id}`], ttl: 300 }
 * );
 *
 * // Later, when a user is updated:
 * await getUser.invalidateTag(`user:${userId}`);
 * ```
 */
export function createCache(opts: CreateCacheOptions): Cache {
  let counters = emptyMetrics(opts.layers.length);

  function reportError(error: unknown, context: CacheErrorContext): void {
    counters.errors++;
    if (opts.onError) opts.onError(error, context);
    else console.error(`[server-cache] ${context.operation} failed:`, error);
  }

  const timeoutMs = opts.layerTimeout ?? 1000;
  const layers = opts.layers.map(
    (store, index) =>
      new Layer(store, index, {
        timeoutMs,
        maxFailures: opts.circuitBreaker?.failures ?? 5,
        cooldownMs: (opts.circuitBreaker?.cooldown ?? 30) * 1000,
        onError: reportError,
      }),
  );
  const localLayers = layers.filter((layer) => !layer.store.shared);
  const sharedLayers = layers.filter((layer) => layer.store.shared);

  const reads = new StampedeGuard();
  const computations = new StampedeGuard();
  const refreshes = new StampedeGuard();
  const operations = new Set<Operation>();

  async function track<T>(key: string, tags: string[], run: (op: Operation) => Promise<T>) {
    const op: Operation = { key, tags, obsolete: false };
    operations.add(op);
    try {
      return await run(op);
    } finally {
      operations.delete(op);
    }
  }

  // ------------------------------------------------------------------
  // Layers: read and write
  // ------------------------------------------------------------------
  async function writeTo(
    targets: Layer[],
    op: Operation,
    entry: CacheEntry<unknown>,
    snapshots?: Map<Layer, TagSnapshot | undefined>,
  ): Promise<void> {
    await Promise.all(
      targets.map(async (layer) => {
        const snapshot = snapshots?.get(layer);
        // Unknown tag versions: storing could resurrect invalidated data.
        if (snapshots && layer.store.snapshot && !snapshot) return;
        if (op.obsolete) return;

        await layer.attempt("set", async (store) => {
          await store.set(op.key, entry, snapshot);
          for (const tag of entry.tags) await store.addTagKeys?.(tag, [op.key]);
        });
        // Invalidated while writing: the write may have landed afterwards.
        if (op.obsolete) await layer.attempt("set", (store) => store.delete(op.key));
      }),
    );
  }

  async function readLayers<T>(op: Operation): Promise<Found<T> | null> {
    for (const [index, layer] of layers.entries()) {
      const entry = await layer.attempt("get", (store) => store.get<T>(op.key));
      if (!entry || isExpired(entry)) continue;
      // Back-fill faster layers (e.g. populate L1 from an L2 hit)
      await writeTo(layers.slice(0, index), op, entry);
      return { entry, layer: index };
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Invalidation
  // ------------------------------------------------------------------
  async function invalidateLocally(target: Invalidation): Promise<void> {
    for (const op of operations) {
      const matches =
        target.type === "clear" ||
        (target.type === "key" ? op.key === target.value : op.tags.includes(target.value));
      if (!matches) continue;
      op.obsolete = true;
      // Whoever asks from now on must not receive the older result.
      reads.forget(op.key);
      computations.forget(op.key);
    }
    await Promise.all(localLayers.map((layer) => layer.require((s) => applyTo(s, target))));
  }

  function applyTo(store: Layer["store"], target: Invalidation): Promise<void> {
    if (target.type === "clear") return store.clear();
    return target.type === "key" ? store.delete(target.value) : store.deleteTag(target.value);
  }

  const origin = crypto.randomUUID();

  async function invalidate(target: Invalidation): Promise<void> {
    // Shared layers first: otherwise a concurrent read could copy the old
    // entry from Redis back into memory right after memory was cleaned.
    const shared = await Promise.allSettled(
      sharedLayers.map((layer) => layer.require((store) => applyTo(store, target))),
    );
    const local = await Promise.allSettled([invalidateLocally(target)]);
    const published = await Promise.allSettled(opts.bus ? [publish({ origin, ...target })] : []);

    const failure = [...shared, ...local, ...published].find((r) => r.status === "rejected");
    if (failure) throw failure.reason;
  }

  async function publish(message: InvalidationMessage): Promise<void> {
    try {
      await withTimeout(opts.bus!.publish(message), timeoutMs);
    } catch (error) {
      reportError(error, { operation: "publish" });
      throw error;
    }
  }

  // Errors are already reported by the layer.
  const receive = (target: Invalidation) => void invalidateLocally(target).catch(() => {});
  const subscription = opts.bus
    ?.subscribe(
      (message) => {
        if (message.origin !== origin) receive(message);
      },
      // Messages may have been lost while disconnected: start afresh.
      () => receive({ type: "clear" }),
    )
    .catch((error: unknown) => {
      reportError(error, { operation: "subscribe" });
      return undefined;
    });

  // ------------------------------------------------------------------
  // Tenants
  // ------------------------------------------------------------------
  async function currentTenant(option?: false): Promise<string | undefined> {
    if (!opts.tenant || option === false) return undefined;
    const tenant = await opts.tenant();
    if (typeof tenant !== "string" || tenant === "") {
      throw new Error(
        "server-cache: no current tenant. Use `tenant: false` for data shared by all tenants.",
      );
    }
    return tenant;
  }

  async function invalidateTags(tenant: string | undefined, tags: string[]): Promise<void> {
    await Promise.all(tags.map((tag) => invalidate({ type: "tag", value: userTag(tenant, tag) })));
  }

  function invalidationFor(resolve: () => Promise<string | undefined>): CacheInvalidation {
    return {
      invalidateTag: async (...tags) => invalidateTags(await resolve(), tags),
      invalidateNamespace: async (namespace) =>
        invalidate({ type: "tag", value: namespaceTag(await resolve(), namespace) }),
    };
  }

  // ------------------------------------------------------------------
  // wrap() — the public factory
  // ------------------------------------------------------------------
  function wrap<TArgs extends unknown[], TReturn>(
    fn: (...args: TArgs) => TReturn | Promise<TReturn>,
    wrapOpts: WrapOptions<TArgs, TReturn>,
  ): CachedFunction<TArgs, TReturn> {
    const { namespace, revalidate } = wrapOpts ?? {};
    if (!namespace && !wrapOpts?.key) {
      throw new Error(
        "server-cache: pass a `namespace` (or a `key`). Without it, two functions called with " +
          "the same arguments would read each other's data.",
      );
    }

    const toKey = (tenant: string | undefined, args: TArgs) =>
      buildKey(tenant, namespace, wrapOpts.key ? wrapOpts.key(...args) : serializeArgs(args));

    function toExpiry(value: TReturn, args: TArgs): number | undefined {
      const option = wrapOpts.ttl;
      const chosen = typeof option === "function" ? option(value, ...args) : option;
      const ttl = chosen ?? opts.defaultTtl ?? Infinity;
      if (ttl === Infinity) return undefined;
      const jitter = Math.min(1, Math.max(0, opts.ttlJitter ?? 0));
      return Date.now() + ttl * 1000 * (1 - Math.random() * jitter);
    }

    /** Calls the source and stores the result. */
    async function compute(op: Operation, args: TArgs): Promise<TReturn> {
      // Tag versions must predate the source call, to detect later changes.
      const snapshots = new Map<Layer, TagSnapshot | undefined>();
      await Promise.all(
        layers.map(async (layer) => {
          if (!layer.store.snapshot) return;
          const taken = await layer.attempt("snapshot", (store) => store.snapshot!(op.tags));
          snapshots.set(layer, taken);
        }),
      );

      const start = Date.now();
      const value = await fn(...args);
      opts.onMiss?.(op.key, Date.now() - start);

      const expiresAt = toExpiry(value, args);
      // Written so that NaN isn't stored either: it would never expire.
      if (expiresAt === undefined || expiresAt > Date.now()) {
        await writeTo(layers, op, { value, expiresAt, tags: op.tags }, snapshots);
      }
      return value;
    }

    /** Resolves to false if another server holds the lock, undefined if it can't be used. */
    async function acquireLock(key: string, token: string): Promise<boolean | undefined> {
      if (!opts.lock) return undefined;
      try {
        const ttlMs = (opts.lock.ttl ?? 30) * 1000;
        return await withTimeout(opts.lock.provider.acquire(key, token, ttlMs), timeoutMs);
      } catch (error) {
        reportError(error, { operation: "lock" });
        return undefined; // no coordination available: don't wait for anyone
      }
    }

    async function releaseLock(key: string, token: string): Promise<void> {
      try {
        await withTimeout(opts.lock!.provider.release(key, token), timeoutMs);
      } catch (error) {
        reportError(error, { operation: "lock" });
      }
    }

    /** Computes a missing value, or waits for the server already doing it. */
    async function computeOnce(op: Operation, args: TArgs): Promise<TReturn> {
      const token = crypto.randomUUID();
      const deadline = Date.now() + (opts.lock?.wait ?? 5) * 1000;

      let acquired = await acquireLock(op.key, token);
      while (acquired === false && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
        const found = await readLayers<TReturn>(op);
        if (found) return found.entry.value;
        acquired = await acquireLock(op.key, token); // the other server may have failed
      }
      if (!acquired) return compute(op, args);

      try {
        // It may have been stored between our read and the lock.
        const found = await readLayers<TReturn>(op);
        return found ? found.entry.value : await compute(op, args);
      } finally {
        await releaseLock(op.key, token);
      }
    }

    function isRefreshDue(entry: CacheEntry<unknown>): boolean {
      if (revalidate === undefined || entry.expiresAt === undefined) return false;
      return Date.now() > entry.expiresAt - revalidate * 1000;
    }

    function count(kind: "hits" | "misses"): void {
      counters[kind]++;
      if (namespace) (counters.namespaces[namespace] ??= { hits: 0, misses: 0 })[kind]++;
    }

    async function execute(...args: TArgs): Promise<TReturn> {
      const tenant = await currentTenant(wrapOpts.tenant);
      const key = toKey(tenant, args);
      const ownTags = typeof wrapOpts.tags === "function" ? wrapOpts.tags(...args) : wrapOpts.tags;
      const tags = (ownTags ?? []).map((tag) => userTag(tenant, tag));
      if (namespace) tags.push(namespaceTag(tenant, namespace));
      if (tenant !== undefined) tags.push(tenantTag(tenant));

      const share = (run: (op: Operation) => Promise<TReturn>) =>
        computations.run(key, () => track(key, tags, run));

      const refresh = async () => {
        const token = crypto.randomUUID();
        const acquired = await acquireLock(key, token);
        if (acquired === false) return; // another server is on it
        try {
          await share((op) => compute(op, args));
        } finally {
          if (acquired) await releaseLock(key, token);
        }
      };

      const found = await reads.run(key, () => track(key, tags, (op) => readLayers<TReturn>(op)));

      if (found) {
        count("hits");
        counters.hitsByLayer[found.layer]!++;
        opts.onHit?.(key, found.layer);

        // Stale-While-Revalidate: return the current value, refresh in background
        if (isRefreshDue(found.entry)) {
          counters.staleHits++;
          if (!refreshes.has(key)) {
            refreshes
              .run(key, refresh)
              .catch((error: unknown) => reportError(error, { operation: "refresh" }));
          }
        }
        return found.entry.value;
      }

      count("misses");
      if (computations.has(key)) counters.coalesced++;
      return share((op) => computeOnce(op, args));
    }

    return Object.assign(execute, {
      invalidate: async (...args: TArgs) =>
        invalidate({ type: "key", value: toKey(await currentTenant(wrapOpts.tenant), args) }),
      invalidateKey: async (key: string) =>
        invalidate({
          type: "key",
          value: buildKey(await currentTenant(wrapOpts.tenant), namespace, key),
        }),
      invalidateTag: async (...tags: string[]) =>
        invalidateTags(await currentTenant(wrapOpts.tenant), tags),
      clearAll: () => invalidate({ type: "clear" }),
    });
  }

  return Object.assign(wrap, {
    ...invalidationFor(() => currentTenant()),
    tenant: (id: string) => ({
      ...invalidationFor(async () => id),
      clear: () => invalidate({ type: "tag", value: tenantTag(id) }),
    }),
    clear: () => invalidate({ type: "clear" }),
    metrics: (): CacheMetrics => {
      const total = counters.hits + counters.misses;
      return structuredClone({ ...counters, hitRate: total ? counters.hits / total : 0 });
    },
    resetMetrics: () => {
      counters = emptyMetrics(opts.layers.length);
    },
    close: async () => {
      await (
        await subscription
      )?.();
    },
  });
}

// ---------------------------------------------------------------------------
// Re-export MemoryStore as the default L1 so callers don't need a separate
// import for the most common setup.
// ---------------------------------------------------------------------------
export { MemoryStore } from "./memory";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCache } from "../src/cache";
import { buildKey, serializeArgs } from "../src/keys";
import { MemoryStore } from "../src/memory";
import type { CacheStore } from "../src/types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A shared layer whose availability the test controls. */
function flakyStore() {
  const inner = new MemoryStore();
  const state = { mode: "up" as "up" | "down" | "hang", calls: 0 };
  const via = async <T>(run: () => Promise<T>): Promise<T> => {
    state.calls++;
    if (state.mode === "down") throw new Error("ECONNREFUSED");
    if (state.mode === "hang") return new Promise<T>(() => {});
    return run();
  };
  const store: CacheStore = {
    shared: true,
    get: (key) => via(() => inner.get(key)) as never,
    set: (key, entry) => via(() => inner.set(key, entry)),
    delete: (key) => via(() => inner.delete(key)),
    deleteTag: (tag) => via(() => inner.deleteTag(tag)),
    clear: () => via(() => inner.clear()),
  };
  return { store, state };
}

afterEach(() => vi.restoreAllMocks());

describe("keys", () => {
  it("refuses a function without namespace or key", () => {
    const cache = createCache({ layers: [new MemoryStore()] });
    expect(() => cache(async (id: string) => id, {})).toThrow(/namespace/);
  });

  it("keeps functions with the same arguments apart", async () => {
    const cache = createCache({ layers: [new MemoryStore()] });
    const user = cache(async (id: string) => `user ${id}`, { namespace: "users" });
    const post = cache(async (id: string) => `post ${id}`, { namespace: "posts" });
    expect([await user("1"), await post("1")]).toEqual(["user 1", "post 1"]);
  });

  it("serialises distinct arguments distinctly", () => {
    const date = new Date(0);
    const values: unknown[] = [
      null,
      undefined,
      "null",
      "undefined",
      NaN,
      Infinity,
      1,
      "1",
      1n,
      "1n",
      true,
      "true",
      date,
      date.toJSON(),
      "Date(0)",
      [],
      {},
      [[]],
      { a: 1 },
      { a: undefined },
      "",
      ["a,b"],
      ["a", "b"],
    ];
    expect(new Set(values.map((v) => serializeArgs([v]))).size).toBe(values.length);
    expect(serializeArgs([{ a: 1, b: 2 }])).toBe(serializeArgs([{ b: 2, a: 1 }]));
    expect(() => serializeArgs([new Map()])).toThrow(/key/);
    expect(() => serializeArgs([() => 1])).toThrow(/key/);
  });

  it("can't be crafted to reach another scope", () => {
    const target = buildKey("acme", "users", "1");
    expect(buildKey(undefined, undefined, target)).not.toBe(target);
    expect(buildKey("acme|n:users", undefined, "1")).not.toBe(target);
    expect(buildKey("acme", undefined, "n:users|1")).not.toBe(target);
    expect(buildKey(undefined, "x", "k")).not.toBe(buildKey("-", "x", "k"));
  });
});

describe("tenants", () => {
  function setup() {
    let tenant: string | undefined = "acme";
    const cache = createCache({ layers: [new MemoryStore()], tenant: async () => tenant });
    const source = vi.fn(async (id: string) => `${tenant}:${id}`);
    const get = cache(source, { namespace: "docs", tags: ["list"] });
    const as = <T>(id: string | undefined, run: () => T) => ((tenant = id), run());
    return { cache, source, get, as };
  }

  it("isolates values and invalidations", async () => {
    const { get, as, source, cache } = setup();
    expect(await as("acme", () => get("1"))).toBe("acme:1");
    expect(await as("globex", () => get("1"))).toBe("globex:1");
    expect(await as("acme", () => get("1"))).toBe("acme:1");
    expect(source).toHaveBeenCalledTimes(2);

    await as("acme", () => get.invalidateTag("list"));
    await as("globex", () => get("1"));
    expect(source).toHaveBeenCalledTimes(2);
    await as("acme", () => get("1"));
    expect(source).toHaveBeenCalledTimes(3);

    await cache.tenant("globex").clear();
    await as("acme", () => get("1"));
    expect(source).toHaveBeenCalledTimes(3);
    await as("globex", () => get("1"));
    expect(source).toHaveBeenCalledTimes(4);
  });

  it("throws without a tenant, unless the data is declared shared", async () => {
    const { get, as, source, cache } = setup();
    for (const missing of [undefined, ""]) {
      await expect(as(missing, () => get("1"))).rejects.toThrow(/tenant/);
    }
    expect(source).not.toHaveBeenCalled();
    const shared = cache(async () => "common", { namespace: "countries", tenant: false });
    expect(await as(undefined, () => shared())).toBe("common");
  });
});

describe("invalidation", () => {
  it("by namespace, by arguments, and across functions by tag", async () => {
    const cache = createCache({ layers: [new MemoryStore()] });
    const a = vi.fn(async (id: string) => id);
    const b = vi.fn(async (id: string) => id);
    const getA = cache(a, { namespace: "a", tags: ["both"] });
    const getB = cache(b, { namespace: "b", tags: ["both"] });
    const load = () => Promise.all([getA("1"), getA("2"), getB("1")]);

    await load();
    await cache.invalidateNamespace("a");
    await load();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([4, 1]);
    await getA.invalidate("1");
    await load();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([5, 1]);
    await cache.invalidateTag("both");
    await load();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([7, 2]);
  });

  it("does not store or share a value computed before the invalidation", async () => {
    const cache = createCache({ layers: [new MemoryStore()] });
    const gate = deferred();
    let db = "old";
    const get = cache(
      async () => {
        const value = db;
        if (value === "old") await gate.promise;
        return value;
      },
      { namespace: "x", tags: ["t"] },
    );
    const before = get();
    await sleep(5);
    db = "new";
    await get.invalidateTag("t");
    expect(await get()).toBe("new");
    gate.resolve();
    expect(await before).toBe("old");
    expect(await get()).toBe("new");
  });

  it("rejects if the shared layer fails, but still cleans memory", async () => {
    const { store, state } = flakyStore();
    const memory = new MemoryStore();
    const cache = createCache({ layers: [memory, store], onError: () => {} });
    const get = cache(async () => 1, { namespace: "x", tags: ["t"] });
    await get();
    state.mode = "down";
    await expect(get.invalidateTag("t")).rejects.toThrow("ECONNREFUSED");
    expect(memory.size).toBe(0);
  });
});

describe("TTL", () => {
  it("can depend on the result, and skips caching for 0 or NaN", async () => {
    const cache = createCache({ layers: [new MemoryStore()], defaultTtl: 60 });
    for (const [ttl, calls] of [
      [60, 1],
      [0, 2],
      [NaN, 2],
      [-1, 2],
      [undefined, 1],
    ] as const) {
      const source = vi.fn(async () => "v");
      const get = cache(source, { namespace: `ttl-${ttl}`, ttl: () => ttl });
      await get();
      await get();
      expect(source, `ttl ${ttl}`).toHaveBeenCalledTimes(calls);
    }
  });

  it("applies jitter within bounds", async () => {
    const store = new MemoryStore();
    const set = vi.spyOn(store, "set");
    const cache = createCache({ layers: [store], defaultTtl: 100, ttlJitter: 0.2 });
    const get = cache(async (i: number) => i, { namespace: "j" });
    const now = Date.now();
    await Promise.all(Array.from({ length: 50 }, (_, i) => get(i)));
    const ttls = set.mock.calls.map(([, entry]) => (entry.expiresAt! - now) / 1000);
    expect(Math.min(...ttls)).toBeGreaterThanOrEqual(80);
    expect(Math.max(...ttls)).toBeLessThan(102);
    expect(new Set(ttls).size).toBeGreaterThan(10);
  });

  it("MemoryStore maxTtl caps the time in memory only", async () => {
    const store = new MemoryStore({ maxTtl: 0.02 });
    const expiresAt = Date.now() + 60_000;
    await store.set("k", { value: 1, expiresAt, tags: ["t"] });
    expect((await store.get("k"))?.expiresAt).toBe(expiresAt);
    await sleep(40);
    expect(await store.get("k")).toBeNull();
    expect(await store.keysByTag("t")).toEqual([]);
  });
});

describe("layer failures", () => {
  it("falls back to the source and recovers after the cooldown", async () => {
    const { store, state } = flakyStore();
    const onError = vi.fn();
    const cache = createCache({
      layers: [store],
      onError,
      circuitBreaker: { failures: 2, cooldown: 0.05 },
    });
    const source = vi.fn(async (i: number) => i);
    const get = cache(source, { namespace: "x" });

    state.mode = "down";
    expect(await get(1)).toBe(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { operation: "get", layer: 0 });
    const callsWhenOpen = state.calls;
    for (let i = 0; i < 5; i++) expect(await get(1)).toBe(1);
    expect(state.calls).toBe(callsWhenOpen); // breaker open: layer left alone

    state.mode = "up";
    await sleep(70);
    await get(1);
    source.mockClear();
    await get(1);
    expect(source).not.toHaveBeenCalled();
  });

  it("does not wait for a layer that hangs", async () => {
    const { store, state } = flakyStore();
    state.mode = "hang";
    const cache = createCache({ layers: [store], layerTimeout: 20, onError: () => {} });
    const start = Date.now();
    expect(await cache(async () => "ok", { namespace: "x" })()).toBe("ok");
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("logs errors when no onError is given", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { store, state } = flakyStore();
    state.mode = "down";
    await createCache({ layers: [store] })(async () => 1, { namespace: "x" })();
    expect(log).toHaveBeenCalled();
  });

  it("still propagates errors of the source", async () => {
    const cache = createCache({ layers: [new MemoryStore()] });
    const get = cache(async () => Promise.reject(new Error("db down")), { namespace: "x" });
    await expect(get()).rejects.toThrow("db down");
  });

  it("reports a failed background refresh and keeps the current value", async () => {
    const onError = vi.fn();
    const cache = createCache({ layers: [new MemoryStore()], onError });
    const source = vi.fn(async () => "v1").mockResolvedValueOnce("v1");
    const get = cache(source, { namespace: "x", ttl: 10, revalidate: 20 });
    await get();
    source.mockRejectedValueOnce(new Error("db down"));
    expect(await get()).toBe("v1");
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.any(Error), { operation: "refresh" }),
    );
    expect(await get()).toBe("v1");
  });
});

describe("metrics", () => {
  it("counts hits, misses, coalesced calls and errors", async () => {
    const l1 = new MemoryStore();
    const { store, state } = flakyStore();
    const cache = createCache({ layers: [l1, store], onError: () => {} });
    const get = cache(async (i: number) => (await sleep(5), i), { namespace: "n" });

    await Promise.all([get(1), get(1), get(1)]); // 3 misses, 2 coalesced
    await get(1); // L1 hit
    await l1.clear();
    await get(1); // L2 hit
    expect(cache.metrics()).toMatchObject({
      hits: 2,
      hitsByLayer: [1, 1],
      misses: 3,
      coalesced: 2,
      hitRate: 0.4,
      errors: 0,
      namespaces: { n: { hits: 2, misses: 3 } },
    });
    state.mode = "down";
    await get(2);
    expect(cache.metrics().errors).toBeGreaterThan(0);
    cache.resetMetrics();
    expect(cache.metrics()).toMatchObject({ hits: 0, misses: 0, hitRate: 0, namespaces: {} });
  });
});

import type { CacheErrorContext, CacheStore } from "./types";

export interface LayerPolicy {
  timeoutMs: number;
  maxFailures: number;
  cooldownMs: number;
  onError: (error: unknown, context: CacheErrorContext) => void;
}

/** Rejects if `promise` hasn't settled in time (e.g. commands queued offline). */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`server-cache: no answer after ${ms} ms.`)),
      ms,
    );
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Runs the operations of one layer so that its outages stay its own. */
export class Layer {
  private failures = 0;
  private retryAt = 0;

  constructor(
    readonly store: CacheStore,
    private readonly index: number,
    private readonly policy: LayerPolicy,
  ) {}

  /** Best effort: resolves to `undefined` if the layer fails or is skipped. */
  async attempt<T>(
    operation: CacheErrorContext["operation"],
    run: (store: CacheStore) => Promise<T>,
  ): Promise<T | undefined> {
    if (this.failures >= this.policy.maxFailures && Date.now() < this.retryAt) return undefined;
    try {
      const result = await withTimeout(run(this.store), this.policy.timeoutMs);
      this.failures = 0;
      return result;
    } catch (error) {
      this.failures++;
      this.retryAt = Date.now() + this.policy.cooldownMs;
      this.policy.onError(error, { operation, layer: this.index });
      return undefined;
    }
  }

  /** Always tries, and lets the caller know about failures. */
  async require(run: (store: CacheStore) => Promise<void>): Promise<void> {
    try {
      await withTimeout(run(this.store), this.policy.timeoutMs);
    } catch (error) {
      this.policy.onError(error, { operation: "invalidate", layer: this.index });
      throw error;
    }
  }
}

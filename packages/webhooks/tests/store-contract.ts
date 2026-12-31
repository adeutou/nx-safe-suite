import { beforeEach, describe, expect, it } from "vitest";
import type { WebhookStore } from "../src/index";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Delays are long enough for slow machines.

/** What every store must do. `create` returns an empty one. */
export function describeStore(name: string, create: () => Promise<WebhookStore>): void {
  describe(name, () => {
    let store: WebhookStore;
    beforeEach(async () => {
      store = await create();
    });

    it("reserves an event once, then remembers it", async () => {
      expect(await store.claim("a:é'1", "t1", 60_000)).toBe("claimed");
      expect(await store.claim("a:é'1", "t2", 60_000)).toBe("processing");
      expect(await store.claim("b", "t2", 60_000)).toBe("claimed");
      expect(await store.complete("a:é'1", "t1", 60_000)).toBe(true);
      expect(await store.claim("a:é'1", "t2", 60_000)).toBe("done");
    });

    it("gives an event to one of many", async () => {
      const claims = await Promise.all(
        Array.from({ length: 30 }, (_, i) => store.claim("k", `t${i}`, 60_000)),
      );
      expect(claims.filter((state) => state === "claimed")).toHaveLength(1);
      expect(claims.filter((state) => state === "processing")).toHaveLength(29);
    });

    it("releases the reservation of its owner only", async () => {
      await store.claim("k", "t1", 60_000);
      await store.release("k", "t2");
      expect(await store.claim("k", "t2", 60_000)).toBe("processing");
      await store.release("k", "t1");
      expect(await store.claim("k", "t2", 60_000)).toBe("claimed");
      await store.complete("k", "t2", 60_000);
      await store.release("k", "t2");
      expect(await store.claim("k", "t3", 60_000)).toBe("done");
    });

    it("gives an event again after the lease, and ignores the first owner", async () => {
      await store.claim("k", "t1", 500);
      await sleep(700);
      expect(await store.claim("k", "t2", 60_000)).toBe("claimed");
      expect(await store.complete("k", "t1", 60_000)).toBe(false);
      await store.release("k", "t1");
      expect(await store.claim("k", "t3", 60_000)).toBe("processing");
    });

    it("completes after the lease if nobody else took the event", async () => {
      await store.claim("k", "t1", 300);
      await sleep(500);
      expect(await store.complete("k", "t1", 60_000)).toBe(true);
      expect(await store.claim("k", "t2", 60_000)).toBe("done");
    });

    it("forgets events after the retention, with or without a purge", async () => {
      for (const key of ["k", "l"]) {
        await store.claim(key, "t1", 60_000);
        await store.complete(key, "t1", 600);
      }
      await store.claim("m", "t1", 60_000);
      expect(await store.claim("k", "t2", 60_000)).toBe("done");
      await sleep(800);
      expect(await store.claim("k", "t2", 60_000)).toBe("claimed");
      await store.purge?.();
      expect(await store.claim("k", "t3", 60_000)).toBe("processing");
      expect(await store.claim("l", "t3", 60_000)).toBe("claimed");
      expect(await store.claim("m", "t3", 60_000)).toBe("processing");
    });
  });
}

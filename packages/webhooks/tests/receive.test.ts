import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createWebhook,
  generateSecret,
  github,
  MemoryWebhookStore,
  on,
  signWebhook,
  standard,
} from "../src/index";
import type { WebhookListener, WebhookLog, WebhookOptions } from "../src/index";

const secret = generateSecret();
const Paid = z.object({ type: z.string(), data: z.object({ amount: z.coerce.number() }) });

afterEach(() => vi.restoreAllMocks());

function setup(events: WebhookListener[], options: Partial<WebhookOptions> = {}) {
  const logs: WebhookLog[] = [];
  const errors: unknown[] = [];
  const store = new MemoryWebhookStore();
  const handle = createWebhook({
    name: "test",
    verifier: standard({ secret }),
    store,
    events,
    onEvent: (log) => void logs.push(log),
    onError: (error) => void errors.push(error),
    ...options,
  });
  return { handle, logs, errors, store };
}

async function request(id = "1", payload: unknown = { type: "paid", data: { amount: "5" } }) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers = await signWebhook({ secret, id, body });
  return new Request("https://app.test/api", { method: "POST", headers, body });
}

describe("createWebhook", () => {
  it("gives a verified and typed event to its handler", async () => {
    const seen: unknown[] = [];
    const { handle, logs } = setup([
      on("paid", Paid, ({ payload, ...event }) => {
        const amount: number = payload.data.amount;
        seen.push({ amount, id: event.id, key: event.key, at: event.timestamp });
      }),
    ]);
    const response = await handle(await request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
    expect(seen).toEqual([{ amount: 5, id: "1", key: "test:1", at: expect.any(Date) }]);
    expect(logs).toMatchObject([{ type: "processed", webhook: "test", event: { type: "paid" } }]);
  });

  it("handles an event once, even when it is replayed", async () => {
    const handler = vi.fn();
    const { handle, logs } = setup([on("paid", handler)]);
    const original = await request();
    for (let i = 0; i < 3; i++) expect((await handle(original.clone())).status).toBe(200);
    // Sent again later by the sender: same ID, new signature.
    expect((await handle(await request())).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(logs.map((log) => log.type)).toEqual([
      "processed",
      "duplicate",
      "duplicate",
      "duplicate",
    ]);
  });

  it("refuses untrusted requests without telling why", async () => {
    const handler = vi.fn();
    const { handle, logs } = setup([on("*", handler)]);
    const good = await request();
    const forged = new Request(good.clone(), { body: '{"type":"paid"}', method: "POST" });
    const body = '{"type":"paid"}';
    const old = new Request("https://app.test", {
      method: "POST",
      body,
      headers: await signWebhook({ secret, id: "1", body, timestamp: new Date(0) }),
    });
    const bare = new Request("https://app.test", { method: "POST", body });
    const answers = await Promise.all(
      [forged, old, bare].map(async (r) => (await handle(r)).text()),
    );
    expect(new Set(answers).size).toBe(1);
    expect((await handle(good)).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(logs.flatMap((log) => (log.type === "rejected" ? log.reason : [])).sort()).toEqual([
      "expired",
      "invalid_signature",
      "missing_signature",
    ]);
  });

  it("lets the sender try again after a failure", async () => {
    let calls = 0;
    const { handle, logs } = setup([
      on("paid", () => {
        if (++calls < 3) throw new Error("database password is hunter2");
      }),
    ]);
    const first = await handle(await request());
    expect(first.status).toBe(500);
    expect(await first.text()).not.toContain("hunter2");
    expect((await handle(await request())).status).toBe(500);
    expect((await handle(await request())).status).toBe(200);
    expect((await handle(await request())).status).toBe(200);
    expect(calls).toBe(3);
    expect(logs.map((log) => log.type)).toEqual(["failed", "failed", "processed", "duplicate"]);
  });

  it("does not run an event twice at the same time, nor confirm it too early", async () => {
    let fail = (_: Error) => {};
    const handler = vi.fn(() => new Promise<void>((_, reject) => (fail = reject)));
    const { handle } = setup([on("paid", handler)]);
    const first = handle(await request());
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    const second = await handle(await request());
    expect(second.status).toBe(409);
    expect(second.headers.get("retry-after")).toBe("60");
    fail(new Error("failed"));
    expect((await first).status).toBe(500);
    handler.mockResolvedValue(undefined);
    expect((await handle(await request())).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("refuses what the schema refuses, and accepts it once corrected", async () => {
    const handler = vi.fn();
    const { handle, logs, store } = setup([on("paid", Paid, handler)]);
    const bad = { type: "paid", data: { amount: "secret text" } };
    const response = await handle(await request("1", bad));
    expect(response.status).toBe(422);
    expect(handler).not.toHaveBeenCalled();
    expect(logs).toMatchObject([
      { type: "invalid", issues: [expect.stringMatching(/^data\.amount: /)] },
    ]);
    const fixed = setup([on("paid", handler)], { store });
    expect((await fixed.handle(await request("1", bad))).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("accepts events that have no handler, or gives them to the fallback", async () => {
    const paid = vi.fn();
    const other = vi.fn();
    const { handle, logs } = setup([on("paid", paid)]);
    expect((await handle(await request("1", { type: "other" }))).status).toBe(200);
    expect(logs).toMatchObject([{ type: "ignored" }]);
    const all = setup([on("paid", paid), on("*", other)]);
    await all.handle(await request("1", { type: "other" }));
    await all.handle(await request("2"));
    expect(paid).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("returns the response of the handler", async () => {
    const { handle, logs } = setup([
      on("challenge", z.object({ challenge: z.string() }), ({ payload }) =>
        Response.json({ challenge: payload.challenge }),
      ),
      on("teapot", () => new Response("no", { status: 418 })),
    ]);
    const answer = await handle(await request("1", { type: "challenge", challenge: "abc" }));
    expect(await answer.json()).toEqual({ challenge: "abc" });
    for (let i = 0; i < 2; i++) {
      expect((await handle(await request("2", { type: "teapot" }))).status).toBe(418);
    }
    expect(logs.map((log) => log.type)).toEqual(["processed", "failed", "failed"]);
  });

  it("limits the size of the body, announced or not", async () => {
    const { handle, logs } = setup([on("*", () => {})], { maxBodyBytes: 100 });
    expect((await handle(await request("1", "x".repeat(101)))).status).toBe(413);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 50;
        controller.enqueue(new Uint8Array(50));
      },
    });
    const endless = new Request("https://app.test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await handle(endless)).status).toBe(413);
    expect(sent).toBeLessThan(1000);
    const lying = new Request("https://app.test", {
      method: "POST",
      body: "x",
      headers: { "content-length": "5000" },
    });
    expect((await handle(lying)).status).toBe(413);
    expect(logs).toHaveLength(3);
  });

  it("reads bodies cut in the middle of a character, and refuses invalid ones", async () => {
    const seen: unknown[] = [];
    const { handle } = setup([on("é✓", ({ type }) => void seen.push(type))]);
    const body = '{"type":"é✓"}';
    const headers = await signWebhook({ secret, id: "1", body });
    const send = (bytes: Uint8Array) =>
      handle(
        new Request("https://app.test", {
          method: "POST",
          headers,
          body: new ReadableStream({
            start(controller) {
              for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit),
      );
    expect((await send(new TextEncoder().encode(body))).status).toBe(200);
    expect(seen).toEqual(["é✓"]);
    expect((await send(Uint8Array.of(0x7b, 0xff, 0x7d))).status).toBe(400);
    expect((await send(Uint8Array.of(0xc3))).status).toBe(400);
  });

  it("answers 500 when the secret is missing, and 503 when the store is down", async () => {
    const handler = vi.fn();
    const unset = setup([on("*", handler)], { verifier: standard({ secret: undefined }) });
    expect((await unset.handle(await request())).status).toBe(500);
    expect(unset.errors).toMatchObject([{ message: expect.stringMatching(/secret is empty/) }]);
    const down = setup([on("*", handler)]);
    vi.spyOn(down.store, "claim").mockRejectedValue(new Error("down"));
    const response = await down.handle(await request());
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(handler).not.toHaveBeenCalled();
  });

  it("reports a body that was already read", async () => {
    const { handle, errors } = setup([on("*", () => {})]);
    const req = await request();
    await req.text();
    expect((await handle(req)).status).toBe(500);
    expect(errors).toMatchObject([{ message: expect.stringMatching(/body was read/) }]);
  });

  it("tries again to remember an event, and accepts it anyway", async () => {
    const { handle, store, errors } = setup([on("*", () => {})]);
    vi.spyOn(store, "complete").mockRejectedValueOnce(new Error("reset"));
    expect((await handle(await request())).status).toBe(200);
    expect(errors).toHaveLength(1);
    expect(await store.claim("test:1", "x", 1000)).toBe("done");
    vi.spyOn(store, "complete").mockResolvedValue(false);
    expect((await handle(await request("2"))).status).toBe(200);
    expect(errors.at(-1)).toMatchObject({
      message: expect.stringMatching(/longer than the lease/),
    });
  });

  it("runs `wrap` around handlers, and survives failing listeners", async () => {
    const seen: unknown[] = [];
    const { handle, errors } = setup(
      [
        on("paid", () => {
          throw new Error("oops");
        }),
      ],
      {
        wrap: async (event, run) => {
          await run().catch((error: Error) => {
            seen.push([event.type, error.message]);
            throw error;
          });
        },
        onEvent: () => Promise.reject(new Error("listener")),
      },
    );
    expect((await handle(await request())).status).toBe(500);
    expect(seen).toEqual([["paid", "oops"]]);
    expect(errors).toMatchObject([{ message: "listener" }]);
  });

  it("recognises a replay whose unsigned headers were changed", async () => {
    const handler = vi.fn();
    const { handle } = setup([on("*", handler)], { verifier: github({ secret: "s" }) });
    const body = '{"action":"opened"}';
    const signature = `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`;
    for (const [delivery, type] of ["1:issues", "2:issues", "3:push"].map((x) => x.split(":"))) {
      const headers = {
        "x-hub-signature-256": signature,
        "x-github-delivery": delivery!,
        "x-github-event": type!,
      };
      const req = new Request("https://app.test", { method: "POST", headers, body });
      expect((await handle(req)).status).toBe(200);
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps the events of each webhook apart, whatever their IDs", async () => {
    const store = new MemoryWebhookStore();
    const handler = vi.fn();
    const verifier = {
      verify: async () => ({ id: "x", key: "é\0".repeat(500), type: "a", payload: {} }),
    };
    const keys: string[] = [];
    for (const name of ["a", "b"]) {
      const { handle } = setup([on("*", (event) => (keys.push(event.key), handler()))], {
        store,
        name,
        verifier,
      });
      for (let i = 0; i < 2; i++) await handle(new Request("https://a.b", { method: "POST" }));
    }
    expect(handler).toHaveBeenCalledTimes(2);
    expect(keys[0]).toMatch(/^a:sha256-[\da-f]{64}$/);
  });

  it("logs problems to the console by default, without the payload", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { handle } = setup(
      [
        on("paid", Paid, () => {
          throw new Error("oops");
        }),
      ],
      { onEvent: undefined, onError: undefined },
    );
    await handle(await request());
    await handle(await request("2", { type: "paid", data: { amount: "private" } }));
    await handle(new Request("https://a.b", { method: "POST", body: "{}" }));
    expect(error).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("[webhooks] test: request rejected (missing_signature).");
    expect(JSON.stringify(error.mock.calls)).not.toContain("private");
  });

  it("checks its options", () => {
    expect(() => setup([], { name: "a b" })).toThrow(/name/);
    expect(() => setup([], { lease: 0 })).toThrow(/lease/);
    expect(() => setup([], { retention: "9m" })).toThrow(/retention/);
    expect(() => setup([], { retention: "10m" })).not.toThrow();
    expect(() => setup([on("a", () => {}), on("a", () => {})])).toThrow(/two handlers/);
  });
});

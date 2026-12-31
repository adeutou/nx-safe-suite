import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Webhook } from "standardwebhooks";
import { describe, expect, it, vi } from "vitest";
import {
  createWebhook,
  createWebhookSender,
  generateSecret,
  isPrivateHost,
  MemoryWebhookStore,
  on,
  standard,
  WebhookDeliveryError,
} from "../src/index";
import type { SenderOptions } from "../src/index";

const secret = generateSecret();
const event = { url: "https://customer.example/hook?token=private", secret, type: "a", data: 1 };

/** Answers with each status, or fails for 0. */
function fakeFetch(...answers: Array<number | Response>) {
  const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    requests.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: String(init.body),
    });
    const answer = answers[Math.min(requests.length, answers.length) - 1]!;
    if (answer === 0) throw new TypeError("fetch failed");
    return typeof answer === "number" ? new Response(null, { status: answer }) : answer;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

const sender = (options: SenderOptions) =>
  createWebhookSender({ backoff: { initial: 1, max: "1s" }, ...options });

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(WebhookDeliveryError);
  return error as WebhookDeliveryError;
};

describe("createWebhookSender", () => {
  it("sends what the official library accepts", async () => {
    const { fetch, requests } = fakeFetch(204);
    const occurredAt = new Date("2026-01-02T03:04:05Z");
    const result = await sender({ fetch }).send({ ...event, occurredAt });
    expect(result).toEqual({ id: expect.stringMatching(/^msg_/), status: 204, attempts: 1 });
    const { headers, body } = requests[0]!;
    expect(new Webhook(secret).verify(body, headers)).toEqual({
      type: "a",
      timestamp: "2026-01-02T03:04:05.000Z",
      data: 1,
    });
  });

  it("tries again with the same event", async () => {
    const { fetch, requests } = fakeFetch(503, 0, 200);
    expect(await sender({ fetch }).send({ ...event, id: "e1" })).toMatchObject({ attempts: 3 });
    expect(new Set(requests.map(({ body }) => body)).size).toBe(1);
    expect(requests.map(({ headers }) => headers["webhook-id"])).toEqual(["e1", "e1", "e1"]);
  });

  it("gives up after the last attempt, without leaking the URL", async () => {
    const { fetch, requests } = fakeFetch(500);
    const error = await failure(sender({ fetch }).send({ ...event, id: "e1" }));
    expect(error).toMatchObject({ id: "e1", status: 500, attempts: 3, retryable: true });
    expect(error.message).toBe("customer.example answered with status 500.");
    expect(requests).toHaveLength(3);
  });

  it("does not insist when it is useless", async () => {
    for (const status of [301, 307, 400, 401, 404, 410, 422]) {
      const { fetch, requests } = fakeFetch(status);
      const error = await failure(sender({ fetch }).send(event));
      expect(error).toMatchObject({ status, retryable: false, attempts: 1 });
      expect(requests).toHaveLength(1);
    }
  });

  it("respects Retry-After, and leaves long waits to the caller", async () => {
    const answer = (value: string) =>
      new Response(null, { status: 429, headers: { "retry-after": value } });
    const soon = fakeFetch(answer("0"), 200);
    expect(await sender({ fetch: soon.fetch }).send(event)).toMatchObject({ attempts: 2 });
    const late = fakeFetch(answer("120"), 200);
    const error = await failure(sender({ fetch: late.fetch }).send(event));
    expect(error).toMatchObject({ retryAfterMs: 120_000, attempts: 1, retryable: true });
    const date = fakeFetch(answer(new Date(Date.now() + 60_000).toUTCString()));
    const { retryAfterMs } = await failure(sender({ fetch: date.fetch }).send(event));
    expect(retryAfterMs).toBeGreaterThan(50_000);
  });

  it("refuses private addresses", async () => {
    const { fetch, requests } = fakeFetch(200);
    for (const host of [
      "localhost",
      "app.localhost",
      "localhost.",
      "db",
      "metadata.google.internal",
      "127.0.0.1",
      "0x7f.1",
      "2130706433",
      "0",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "224.0.0.1",
      "[::1]",
      "[::]",
      "[fe80::1]",
      "[fd00::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:a9fe:a9fe]",
      "[64:ff9b::7f00:1]",
      "[2002:7f00:1::]",
    ]) {
      const error = await failure(sender({ fetch }).send({ ...event, url: `https://${host}/` }));
      expect(error, host).toMatchObject({ retryable: false, attempts: 0 });
      expect(error.message).toMatch(/not a public address/);
    }
    for (const url of ["http://a.example", "https://u:p@a.example", "ftp://a.example", "nope"]) {
      expect(await failure(sender({ fetch }).send({ ...event, url }))).toMatchObject({
        retryable: false,
      });
    }
    expect(requests).toHaveLength(0);
    for (const host of ["8.8.8.8", "172.32.0.1", "[2606:4700::1111]", "fd.example"]) {
      await sender({ fetch }).send({ ...event, url: `https://${host}/` });
    }
    expect(requests).toHaveLength(4);
  });

  it("recognises private addresses as DNS returns them", () => {
    for (const address of ["::1", "::ffff:127.0.0.1", "10.0.0.1", "fe80::1%eth0", "fd12::1"]) {
      expect(isPrivateHost(address), address).toBe(true);
    }
    for (const address of ["1.1.1.1", "2606:4700::1111", "::ffff:1.1.1.1", "a.example"]) {
      expect(isPrivateHost(address), address).toBe(false);
    }
  });

  it("lets checkUrl refuse", async () => {
    const { fetch, requests } = fakeFetch(200);
    const checkUrl = () => Promise.reject(new Error("resolves to 10.0.0.1"));
    const error = await failure(sender({ fetch, checkUrl }).send(event));
    expect(error).toMatchObject({ retryable: false, cause: { message: "resolves to 10.0.0.1" } });
    expect(requests).toHaveLength(0);
  });

  it("stops when it is asked to", async () => {
    const { fetch } = fakeFetch(500);
    const slow = createWebhookSender({ fetch, backoff: { initial: "1h", max: "1h" } });
    const controller = new AbortController();
    const sending = slow.send({ ...event, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("stop")), 20);
    await expect(sending).rejects.toThrow("stop");
    await expect(slow.send({ ...event, signal: controller.signal })).rejects.toThrow("stop");
  });

  it("checks what it is given", async () => {
    const { fetch } = fakeFetch(200);
    await expect(sender({ fetch }).send({ ...event, secret: "" })).rejects.toThrow(/empty/);
    await expect(sender({ fetch }).send({ ...event, data: undefined })).rejects.toThrow(/data/);
    await expect(sender({ fetch }).send({ ...event, type: "" })).rejects.toThrow(/type/);
    await expect(sender({ fetch }).send({ ...event, id: "a.b" })).rejects.toThrow(/id must/);
    expect(() => createWebhookSender({ maxAttempts: 0 })).toThrow(/maxAttempts/);
  });

  it("reaches a real server, through timeouts, redirections and createWebhook", async () => {
    const seen: unknown[] = [];
    const handle = createWebhook({
      name: "test",
      verifier: standard({ secret }),
      store: new MemoryWebhookStore(),
      events: [on("a", ({ payload }) => void seen.push(payload))],
    });
    let calls = 0;
    const server = createServer(async (req, res) => {
      if (req.url === "/redirect") return void res.writeHead(307, { location: "/hook" }).end();
      if (++calls === 1) return; // never answers
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const response = await handle(
        new Request("http://test", {
          method: "POST",
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(chunks),
        }),
      );
      res.writeHead(response.status).end(await response.text());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const local = sender({ allowPrivateUrls: true, timeout: 1000 });
      const sent = await local.send({ ...event, id: "e1", url: `${origin}/hook`, data: "é" });
      expect(sent).toEqual({ id: "e1", status: 200, attempts: 2 });
      await local.send({ ...event, id: "e1", url: `${origin}/hook`, data: "é" });
      expect(seen).toMatchObject([{ type: "a", data: "é" }]);
      const error = await failure(local.send({ ...event, url: `${origin}/redirect` }));
      expect(error.message).toMatch(/redirection/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

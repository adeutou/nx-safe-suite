import type * as dns from "node:dns";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebhookSender, generateSecret, WebhookDeliveryError } from "../src/index";
import { publicFetch } from "../src/node";
import type * as url from "../src/url";

// Stands for a public address: nothing else can be reached from a test.
const PUBLIC = "127.0.0.2";

const { answers, lookups } = vi.hoisted(() => ({
  answers: [] as string[][],
  lookups: [] as string[],
}));

vi.mock("node:dns", async (original) => ({
  ...(await original<typeof dns>()),
  lookup: (name: string, _options: object, callback: (...args: unknown[]) => void) => {
    lookups.push(name);
    const addresses = answers.shift();
    if (!addresses) return callback(new Error("ENOTFOUND"));
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    );
  },
}));

vi.mock("../src/url", async (original) => {
  const real = await original<typeof url>();
  return { ...real, isPrivateHost: (host: string) => host !== PUBLIC && real.isPrivateHost(host) };
});

describe("publicFetch", () => {
  const requests: { url?: string; host?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, host: req.headers.host, body });
    if (req.url === "/redirect") res.writeHead(307, { location: "http://10.0.0.1/" }).end();
    else if (req.url === "/endless") {
      res.writeHead(200);
      const timer = setInterval(() => res.write("x".repeat(1000)), 1);
      res.on("close", () => clearInterval(timer));
    } else if (req.url === "/busy") res.writeHead(429, { "retry-after": "120" }).end("later");
    else if (req.url !== "/silent") res.writeHead(200).end("ok");
  });
  let port: number;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    answers.length = lookups.length = requests.length = 0;
  });

  const send = (path: string, { host = "hooks.example", timeout = 10_000 } = {}) =>
    createWebhookSender({
      fetch: publicFetch,
      allowPrivateUrls: true, // for http:
      timeout,
      backoff: { initial: 1 },
    }).send({
      url: `http://${host}:${port}${path}`,
      secret: generateSecret(),
      type: "a",
      data: "é",
    });
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => expect.unreachable(),
      (error: unknown) => error as WebhookDeliveryError,
    );

  it("delivers to the address that it checked, resolving the name once", async () => {
    answers.push([PUBLIC], ["127.0.0.1"]); // the second answer would be the attack
    expect(await send("/hook")).toMatchObject({ status: 200, attempts: 1 });
    expect(lookups).toEqual(["hooks.example"]);
    expect(requests).toMatchObject([{ url: "/hook", host: `hooks.example:${port}` }]);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ type: "a", data: "é" });
  });

  it.each([[["127.0.0.1"]], [["::1"]], [["169.254.169.254"]], [[PUBLIC, "10.0.0.1"]]])(
    "refuses names that lead to %j, without trying again",
    async (addresses) => {
      answers.push(addresses, [PUBLIC]);
      const error = await failure(send("/hook"));
      expect(error).toBeInstanceOf(WebhookDeliveryError);
      expect(error).toMatchObject({ retryable: false, attempts: 1 });
      expect(error.message).toMatch(/private address/);
      expect(requests).toHaveLength(0);
    },
  );

  it("checks the name again at each attempt", async () => {
    answers.push([PUBLIC], ["127.0.0.1"]);
    expect(await failure(send("/silent", { timeout: 1000 }))).toMatchObject({
      retryable: false,
      attempts: 2,
    });
    expect(requests).toHaveLength(1);
  });

  it("refuses private addresses written in the URL", async () => {
    for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
      expect(await failure(send("/hook", { host }))).toMatchObject({ retryable: false });
    }
    expect(lookups).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("follows no redirection and does not read the answer", async () => {
    answers.push([PUBLIC], [PUBLIC], [PUBLIC]);
    expect((await failure(send("/redirect"))).message).toMatch(/redirection/);
    expect(await send("/endless")).toMatchObject({ status: 200 });
    expect(await failure(send("/busy"))).toMatchObject({ status: 429, retryAfterMs: 120_000 });
  });

  it("tries again when the name cannot be resolved", async () => {
    answers.push([], [PUBLIC]);
    expect(await send("/hook")).toMatchObject({ attempts: 2 });
  });
});

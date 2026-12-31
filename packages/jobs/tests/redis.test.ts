import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis as Upstash } from "@upstash/redis";
import { describe, expect, it } from "vitest";
import { createJobs, defineJob, fromIoredis, fromNodeRedis, RedisJobStore } from "../src/index";
import { createRedisMock } from "./redis-mock";
import { describeStore } from "./store-contract";

describeStore("RedisJobStore", async () => {
  return new RedisJobStore({ client: fromIoredis(await createRedisMock()) });
});

describe("Redis clients", () => {
  it("adapts node-redis", async () => {
    const calls: unknown[] = [];
    const client = fromNodeRedis({
      eval: async (script, options) => {
        calls.push([script, options]);
        return 1;
      },
    });
    await client.eval("s", ["k"], ["a"]);
    expect(calls).toEqual([["s", { keys: ["k"], arguments: ["a"] }]]);
  });

  it("survives the automatic parsing of Upstash", async () => {
    // The Upstash REST protocol, in front of the mock.
    const redis = await createRedisMock();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        const parsed = JSON.parse(body) as string[] | string[][];
        const pipeline = Array.isArray(parsed[0]);
        const encode = (value: unknown): unknown =>
          Array.isArray(value)
            ? value.map(encode)
            : typeof value === "string" && req.headers["upstash-encoding"] === "base64"
              ? Buffer.from(value).toString("base64")
              : value;
        const results: Array<{ result: unknown }> = [];
        for (const command of (pipeline ? parsed : [parsed]) as string[][]) {
          const [, script, keys, ...rest] = command;
          const reply = await redis.eval(String(script), Number(keys), ...rest);
          results.push({ result: encode(reply) });
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(pipeline ? results : results[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const client = new Upstash({ url: `http://127.0.0.1:${port}`, token: "t" });
      const store = new RedisJobStore({ client });
      const seen: unknown[] = [];
      const upstashJob = defineJob<unknown>({ name: "1", handler: (value) => seen.push(value) });
      const jobs = createJobs({ store, jobs: [upstashJob] });
      for (const payload of [{ a: 1 }, "12", 12, null]) await jobs.enqueue(upstashJob, payload);
      await jobs.drain({ concurrency: 1 });
      expect(seen).toHaveLength(4);
      expect(seen).toEqual(expect.arrayContaining([{ a: 1 }, "12", 12, null]));
    } finally {
      server.close();
    }
  });
});

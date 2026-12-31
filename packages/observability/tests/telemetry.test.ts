import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextError, setup, startSdk, stopSdk } from "./helpers";

afterEach(stopSdk);

describe("without an SDK", () => {
  it("runs everything and logs without trace IDs", async () => {
    const { obs, logs } = setup();
    expect(obs.span("s", () => 1)).toBe(1);
    await expect(obs.span("s", async () => 2)).resolves.toBe(2);
    obs.counter("c").add(1);
    expect(obs.duration("d").time(() => 3)).toBe(3);
    obs.logger.info("x");
    expect(logs[0]).not.toHaveProperty("traceId");
    expect(obs.propagationHeaders()).toEqual({});
    expect(obs.ids()).toEqual({});
  });
});

describe("span", () => {
  let sdk: ReturnType<typeof startSdk>;
  beforeEach(() => {
    sdk = startSdk();
  });

  it("nests spans and links logs to them", async () => {
    const { obs, log } = setup();
    await obs.span("parent", async () => {
      await obs.span("child", async () => obs.logger.info("inside"));
    });
    const [parent, child] = [sdk.span("parent"), sdk.span("child")];
    expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(log("inside")).toMatchObject({
      traceId: child.spanContext().traceId,
      spanId: child.spanContext().spanId,
    });
  });

  it("returns synchronous results as they are", () => {
    const { obs } = setup();
    expect(obs.span("s", () => "value")).toBe("value");
    expect(sdk.spans()).toHaveLength(1);
  });

  it("waits for the lazy thenables of Prisma and Drizzle", async () => {
    const { obs } = setup();
    let endedBeforeQuery: boolean | undefined;
    let spanDuringQuery: string | undefined;
    const query: PromiseLike<number> = {
      then(resolve, reject) {
        endedBeforeQuery = sdk.spans().length > 0;
        spanDuringQuery = trace.getActiveSpan()?.spanContext().spanId;
        return Promise.resolve(5).then(resolve, reject);
      },
    };
    await expect(obs.span("db", () => query)).resolves.toBe(5);
    expect(endedBeforeQuery).toBe(false);
    expect(spanDuringQuery).toBe(sdk.span("db").spanContext().spanId);
  });

  it("records failures without secrets, and rethrows the same error", async () => {
    const { obs } = setup();
    const error = new TypeError("no route to postgres://bob:hunter2@db");
    await expect(obs.span("async", () => Promise.reject(error))).rejects.toBe(error);
    expect(() =>
      obs.span("sync", () => {
        throw error;
      }),
    ).toThrow(error);
    for (const name of ["async", "sync"]) {
      const span = sdk.span(name);
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.attributes["error.type"]).toBe("TypeError");
      expect(span.events[0]?.name).toBe("exception");
      expect(JSON.stringify([span.status, span.events])).not.toContain("hunter2");
    }
  });

  it("does not treat redirect() and notFound() as failures", () => {
    const { obs } = setup();
    for (const digest of ["NEXT_REDIRECT;push;/;307;", "NEXT_HTTP_ERROR_FALLBACK;404"]) {
      const error = nextError(digest);
      expect(() =>
        obs.span("s", () => {
          throw error;
        }),
      ).toThrow(error);
    }
    expect(sdk.spans().map((span) => span.status.code)).toEqual([0, 0]);
  });

  it("redacts attributes and accepts the span options", () => {
    const { obs } = setup();
    obs.span("s", () => {}, {
      kind: SpanKind.CLIENT,
      attributes: { "user.password": "x", url: "https://a:b@c.d", n: 1, tags: ["a"] },
    });
    expect(sdk.span("s").kind).toBe(SpanKind.CLIENT);
    expect(sdk.span("s").attributes).toEqual({
      "user.password": "[REDACTED]",
      url: "https://[REDACTED]@c.d",
      n: 1,
      tags: ["a"],
    });
  });
});

describe("metrics", () => {
  it("records with instruments created before the SDK starts", async () => {
    const { obs } = setup();
    const orders = obs.counter("orders.created", { unit: "{order}" });
    orders.add(1); // Lost: nothing is listening yet.
    const sdk = startSdk();
    orders.add(2, { plan: "pro" });
    const metric = await sdk.metric("orders.created");
    expect(metric?.descriptor.unit).toBe("{order}");
    expect(metric?.dataPoints[0]).toMatchObject({ value: 2, attributes: { plan: "pro" } });
  });

  it("supports the other instruments", async () => {
    const sdk = startSdk();
    const { obs } = setup();
    const upDown = obs.upDownCounter("open");
    upDown.add(3);
    upDown.add(-1);
    obs.gauge("temperature").record(21);
    obs.histogram("size", { unit: "By" }).record(10);
    expect((await sdk.metric("open"))?.dataPoints[0]?.value).toBe(2);
    expect((await sdk.metric("temperature"))?.dataPoints[0]?.value).toBe(21);
    expect((await sdk.metric("size"))?.dataPoints[0]?.value).toMatchObject({ count: 1, sum: 10 });
  });

  it("times functions in seconds, including those that fail", async () => {
    const sdk = startSdk();
    const { obs } = setup();
    const duration = obs.duration("pdf.render");
    await duration.time(() => new Promise((resolve) => setTimeout(resolve, 30)));
    await expect(duration.time(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
    const metric = await sdk.metric("pdf.render");
    expect(metric?.descriptor.unit).toBe("s");
    const value = metric?.dataPoints[0]?.value as { count: number; sum: number };
    expect(value.count).toBe(2);
    expect(value.sum).toBeGreaterThan(0.02);
    expect(value.sum).toBeLessThan(5);
  });
});

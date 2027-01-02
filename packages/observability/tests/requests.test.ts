import { runInNewContext } from "node:vm";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sentryReporter } from "../src/index";
import type { ErrorReporter } from "../src/index";
import { get, nextError, setup, startSdk, stopSdk } from "./helpers";

const REPORTED_KEY = "@nx-safe-suite/observability/reported";
const UUID = /^[\da-f]{8}-[\da-f-]{27}$/;
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PARENT = "b7ad6b7169203331";

let sdk: ReturnType<typeof startSdk>;
beforeEach(() => {
  sdk = startSdk();
});
afterEach(stopSdk);

describe("withRoute", () => {
  it("shares one correlation ID between logs, response and request", async () => {
    const { obs, logs } = setup();
    const handler = obs.withRoute("/api/orders/[id]", async (req, extra: number) => {
      obs.addContext({ userId: "u1" });
      await Promise.resolve();
      obs.logger.info("loading");
      return Response.json({ id: req.headers.get("x-correlation-id"), extra });
    });
    const response = await handler(get({ "x-correlation-id": "req-1" }), 5);
    expect(response.headers.get("x-correlation-id")).toBe("req-1");
    expect(await response.json()).toEqual({ id: "req-1", extra: 5 });
    expect(logs).toHaveLength(2);
    for (const line of logs) expect(line).toMatchObject({ correlationId: "req-1", userId: "u1" });
    expect(logs[1]).toMatchObject({
      level: "info",
      message: "request completed",
      method: "GET",
      route: "/api/orders/[id]",
      status: 200,
      durationMs: expect.any(Number),
      traceId: expect.any(String),
    });
    // The query string may hold secrets.
    expect(JSON.stringify(logs)).not.toContain("not-hex");
  });

  it.each<Record<string, string>>([
    {},
    { "x-correlation-id": 'x"}\u00e9' },
    { "x-correlation-id": "a".repeat(200) },
  ])("generates an ID when there is no valid one", async (headers) => {
    const { obs } = setup();
    const response = await obs.withRoute("/", () => new Response())(get(headers));
    expect(response.headers.get("x-correlation-id")).toMatch(UUID);
  });

  it("adds the ID to immutable responses and keeps an existing one", async () => {
    const { obs } = setup();
    const redirect = obs.withRoute("/", () => Response.redirect("https://shop.test/x", 303));
    const response = await redirect(get({ "x-request-id": "r1" }));
    expect([response.status, response.headers.get("x-correlation-id")]).toEqual([303, "r1"]);

    const own = obs.withRoute(
      "/",
      () => new Response(null, { headers: { "x-correlation-id": "mine" } }),
    );
    expect((await own(get())).headers.get("x-correlation-id")).toBe("mine");
  });

  it("isolates concurrent requests", async () => {
    const { obs, logs } = setup();
    const handler = obs.withRoute("/", async (req) => {
      const id = req.headers.get("x-correlation-id");
      obs.addContext({ mine: id });
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
      obs.logger.info("work", { id });
      return new Response();
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => handler(get({ "x-correlation-id": `r${i}` }))),
    );
    const work = logs.filter((line) => line.message === "work");
    expect(work).toHaveLength(20);
    for (const line of work) {
      expect(line.correlationId).toBe(line.id);
      expect(line.mine).toBe(line.id);
    }
  });

  it("continues the trace of the caller", async () => {
    const { obs } = setup();
    await obs.withRoute(
      "/x",
      () => new Response(),
    )(get({ traceparent: `00-${TRACE}-${PARENT}-01` }));
    const span = sdk.span("GET /x");
    expect(span.spanContext().traceId).toBe(TRACE);
    expect(span.parentSpanContext?.spanId).toBe(PARENT);
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.attributes).toEqual({
      "http.request.method": "GET",
      "http.route": "/x",
      "http.response.status_code": 200,
    });
  });

  it("nests under the span that Next.js opened", async () => {
    const { obs } = setup();
    await trace.getTracer("next.js").startActiveSpan("next", async (span) => {
      await obs.withRoute(
        "/x",
        () => new Response(),
      )(get({ traceparent: `00-${TRACE}-${PARENT}-01` }));
      span.end();
    });
    expect(sdk.span("GET /x").kind).toBe(SpanKind.INTERNAL);
    expect(sdk.span("GET /x").parentSpanContext?.spanId).toBe(
      sdk.span("next").spanContext().spanId,
    );
  });

  it("logs, reports and rethrows unexpected errors", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const error = new TypeError("boom");
    const handler = obs.withRoute("/x", () => {
      throw error;
    });
    await expect(handler(get({ "x-correlation-id": "r1" }))).rejects.toBe(error);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "error",
      message: "request failed",
      status: 500,
      err: { message: "boom" },
    });
    const { traceId, spanId } = sdk.span("GET /x").spanContext();
    expect(reporter.mock.calls).toEqual([
      [
        error,
        expect.objectContaining({
          level: "error",
          handled: false,
          correlationId: "r1",
          traceId,
          spanId,
          tags: { route: "/x", method: "GET" },
        }),
      ],
    ]);
    expect(sdk.span("GET /x").status.code).toBe(SpanStatusCode.ERROR);
  });

  it("logs the request even when its error was already captured", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const handler = obs.withRoute("/x", () => {
      const error = new Error("boom");
      obs.captureException(error);
      throw error;
    });
    await expect(handler(get())).rejects.toThrow("boom");
    expect(reporter).toHaveBeenCalledTimes(1);
    expect(logs.map((line) => line.message)).toEqual(["boom", "request failed"]);
  });

  it("marks 5xx responses as failed", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    await obs.withRoute("/x", () => new Response(null, { status: 503 }))(get());
    expect(logs[0]).toMatchObject({ level: "error", message: "request completed", status: 503 });
    expect(sdk.span("GET /x").status.code).toBe(SpanStatusCode.ERROR);
    expect(reporter).not.toHaveBeenCalled();
  });

  it.each([
    ["NEXT_REDIRECT;replace;/login;307;", 307],
    ["NEXT_REDIRECT;replace;/a;b;308;", 308],
    ["NEXT_HTTP_ERROR_FALLBACK;403", 403],
    ["NEXT_NOT_FOUND", 404],
  ])("lets %s through as a %i", async (digest, status) => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const error = nextError(digest);
    const handler = obs.withRoute("/x", () => {
      throw error;
    });
    await expect(handler(get())).rejects.toBe(error);
    expect(logs).toMatchObject([{ level: "info", status }]);
    expect(reporter).not.toHaveBeenCalled();
    expect(sdk.span("GET /x").status.code).toBe(SpanStatusCode.UNSET);
  });

  it("ignores the exceptions that switch to dynamic rendering", async () => {
    const { obs, logs } = setup();
    const handler = obs.withRoute("/x", () => {
      throw nextError("DYNAMIC_SERVER_USAGE");
    });
    await expect(handler(get())).rejects.toThrow();
    expect(logs).toEqual([]);
  });

  it("measures durations by route, method and status", async () => {
    const { obs } = setup();
    await obs.withRoute("/x", () => new Response())(get());
    const odd = Object.defineProperty(get(), "method", { value: "BREW" });
    await obs.withRoute("/x", () => new Response(null, { status: 500 }))(odd);
    const metric = await sdk.metric("http.server.request.duration");
    expect(metric?.descriptor.unit).toBe("s");
    expect(metric?.dataPoints.map((point) => point.attributes)).toEqual([
      { "http.request.method": "GET", "http.route": "/x", "http.response.status_code": 200 },
      {
        "http.request.method": "_OTHER",
        "http.route": "/x",
        "http.response.status_code": 500,
        "error.type": "500",
      },
    ]);
  });
});

describe("withAction and operation", () => {
  it("uses the correlation ID of the request in actions", async () => {
    const { obs, log } = setup({ headers: async () => new Headers({ "x-request-id": "r9" }) });
    const add = obs.withAction("cart.add", async (a: number, b: number) => {
      obs.logger.info("adding");
      return a + b;
    });
    await expect(add(1, 2)).resolves.toBe(3);
    expect(log("adding")?.correlationId).toBe("r9");
    expect(sdk.span("cart.add").attributes).toEqual({ "operation.name": "cart.add" });
  });

  it("runs actions outside of a request", async () => {
    const { obs, log } = setup({
      headers: () => {
        throw new Error("`headers` was called outside a request scope");
      },
    });
    await obs.withAction("a", () => obs.logger.info("x"))();
    expect(log("x")?.correlationId).toMatch(UUID);
  });

  it("keeps the correlation ID given to a job, or that of its parent", async () => {
    const { obs, log } = setup();
    await obs.operation(
      "job",
      async () => {
        obs.addContext({ outer: 1 });
        await obs.operation("nested", () => {
          obs.addContext({ inner: 1 });
          obs.logger.info("nested");
        });
        obs.logger.info("after");
      },
      { correlationId: "j1" },
    );
    expect(log("nested")).toMatchObject({ correlationId: "j1", outer: 1, inner: 1 });
    expect(log("after")).toMatchObject({ correlationId: "j1", outer: 1 });
    expect(log("after")).not.toHaveProperty("inner");
  });

  it("reports failures once across nested operations, and counts them", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const run = obs.operation("outer", () =>
      obs.operation("inner", () => {
        throw new RangeError("bad");
      }),
    );
    await expect(run).rejects.toThrow("bad");
    expect(reporter).toHaveBeenCalledTimes(1);
    expect(logs).toMatchObject([{ message: "operation failed", operation: "inner" }]);
    const metric = await sdk.metric("app.operation.duration");
    expect(metric?.dataPoints.map((point) => point.attributes)).toEqual([
      { "operation.name": "inner", "error.type": "RangeError" },
      { "operation.name": "outer", "error.type": "RangeError" },
    ]);
  });

  it("lets redirect() through", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const error = nextError("NEXT_REDIRECT;push;/;303;");
    await expect(obs.withAction("a", () => Promise.reject(error))()).rejects.toBe(error);
    expect(reporter).not.toHaveBeenCalled();
    expect(logs).toMatchObject([{ level: "debug" }]);
  });
});

describe("error reporting", () => {
  it("reports each error once, but every primitive", () => {
    const reporter = vi.fn();
    const { obs } = setup({ reporters: [reporter] });
    const error = Object.freeze(new Error("x"));
    obs.captureException(error);
    obs.captureException(error);
    obs.captureException("text");
    obs.captureException("text");
    expect(reporter).toHaveBeenCalledTimes(3);
  });

  it("redacts the fields sent along", () => {
    const reporter = vi.fn<ErrorReporter>();
    const { obs, logs } = setup({ reporters: [reporter] });
    obs.captureException(new Error("x"), {
      message: "payment failed",
      level: "warn",
      tags: { provider: "stripe" },
      fields: { password: "p", amount: 5 },
    });
    expect(reporter.mock.calls[0]?.[1]).toEqual({
      level: "warn",
      handled: true,
      tags: { provider: "stripe" },
      fields: { password: "[REDACTED]", amount: 5 },
    });
    expect(logs[0]).toMatchObject({ level: "warn", message: "payment failed", amount: 5 });
  });

  it("survives failing reporters and hands the work to waitUntil", async () => {
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const good = vi.fn();
    const { obs, logs } = setup({
      waitUntil,
      reporters: [
        () => {
          throw new Error("sync");
        },
        () => Promise.reject(new Error("async")),
        good,
      ],
    });
    obs.captureException(new Error("x"));
    await waitUntil.mock.calls[0]?.[0];
    expect(good).toHaveBeenCalledTimes(1);
    expect(logs.map((line) => line.reason).filter(Boolean)).toEqual(["sync", "async"]);
  });

  it("does not depend on waitUntil working", () => {
    const { obs } = setup({
      reporters: [vi.fn()],
      waitUntil: () => {
        throw new Error("`after` was called outside a request scope");
      },
    });
    expect(() => obs.captureException(new Error("x"))).not.toThrow();
  });

  it("maps reports to Sentry", async () => {
    const sentry = {
      captureException: vi.fn(() => "id"),
      flush: vi.fn(() => Promise.resolve(true)),
    };
    const { obs } = setup({ reporters: [sentryReporter(sentry, { flushTimeoutMs: 500 })] });
    const error = new Error("x");
    await obs.operation(
      "job",
      () => obs.captureException(error, { level: "warn", tags: { a: "b" }, fields: { n: 1 } }),
      { correlationId: "j1" },
    );
    const { traceId, spanId } = sdk.span("job").spanContext();
    expect(sentry.captureException.mock.calls).toEqual([
      [
        error,
        {
          captureContext: {
            level: "warning",
            tags: {
              a: "b",
              correlation_id: "j1",
              "otel.trace_id": traceId,
              "otel.span_id": spanId,
            },
            extra: { n: 1 },
          },
          mechanism: { type: "nx-safe-suite", handled: true },
        },
      ],
    ]);
    expect(sentry.flush).toHaveBeenCalledWith(500);
  });
});

describe("onRequestError", () => {
  const request = {
    path: "/orders?token=not-hex",
    method: "GET",
    headers: { "x-request-id": ["r1"] },
  };
  const context = { routerKind: "App Router", routePath: "/orders", routeType: "render" };

  it("reports rendering errors and waits for them to be sent", async () => {
    let sent = false;
    const { obs, logs } = setup({
      reporters: [
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          sent = true;
        },
      ],
    });
    await obs.onRequestError(new Error("x"), request, context);
    expect(sent).toBe(true);
    expect(logs).toMatchObject([{ correlationId: "r1", route: "/orders", routeType: "render" }]);
    expect(JSON.stringify(logs)).not.toContain("not-hex");
  });

  it("skips what another copy of the module reported, and redirects", async () => {
    const { obs } = setup();
    const error = new Error("x");
    await expect(
      obs.withRoute("/x", () => {
        throw error;
      })(get()),
    ).rejects.toBe(error);

    vi.resetModules();
    const copy = await import("../src/index");
    const logs: unknown[] = [];
    const other = copy.createObservability({
      serviceName: "shop",
      sinks: [(record) => logs.push(record)],
    });
    await other.onRequestError(error, request, context);
    await other.onRequestError(nextError("NEXT_NOT_FOUND"), request, context);
    expect(logs).toEqual([]);
    await obs.operation("job", () => other.logger.info("x"), { correlationId: "j1" });
    expect(logs).toMatchObject([{ correlationId: "j1" }]);
  });
});

describe("errors of the Edge sandbox", () => {
  it("are described, and recognised once reported", async () => {
    const reporter = vi.fn();
    const { obs, logs } = setup({ reporters: [reporter] });
    const error: unknown = runInNewContext('new TypeError("edge boom")');
    expect(error).not.toBeInstanceOf(Error);
    obs.captureException(error);
    obs.captureException(error);
    expect(reporter).toHaveBeenCalledTimes(1);
    expect(logs).toMatchObject([
      { message: "edge boom", err: { name: "TypeError", stack: expect.any(String) } },
    ]);
    // Marked on the error itself, which the sandbox and the server share.
    expect(runInNewContext("error[Symbol.for(key)]", { error, key: REPORTED_KEY })).toBe(true);
    expect(Object.keys(error as object)).toEqual([]);
  });
});

describe("propagationHeaders", () => {
  it.each([true, false])("continues the trace (W3C propagator: %s)", async (propagator) => {
    stopSdk();
    sdk = startSdk({ propagator });
    const { obs } = setup();
    const headers = await obs.operation("job", () => obs.propagationHeaders(), {
      correlationId: "j1",
    });
    const { traceId, spanId } = sdk.span("job").spanContext();
    expect(headers).toMatchObject({
      traceparent: `00-${traceId}-${spanId}-01`,
      "x-correlation-id": "j1",
    });
  });
});

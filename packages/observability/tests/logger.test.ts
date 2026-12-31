import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleSink, createObservability, otelLogSink } from "../src/index";
import type { LogRecord } from "../src/index";
import { setup, startSdk, stopSdk } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  stopSdk();
});

describe("logger", () => {
  it("writes flat records that describe the service", () => {
    const { obs, logs } = setup({ version: "abc123", environment: "production" });
    obs.logger.info("order placed", { orderId: 7 });
    expect(logs).toEqual([
      {
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        level: "info",
        message: "order placed",
        service: "shop",
        version: "abc123",
        environment: "production",
        orderId: 7,
      },
    ]);
  });

  it("filters by level", () => {
    const { obs, logs } = setup({ level: "warn" });
    for (const level of ["debug", "info", "warn", "error", "fatal"] as const) {
      obs.logger[level](level);
    }
    expect(logs.map((line) => line.level)).toEqual(["warn", "error", "fatal"]);
    expect(obs.logger.isLevelEnabled("info")).toBe(false);
  });

  it("rejects an unknown level at startup", () => {
    expect(() => setup({ level: "verbose" as never })).toThrow(/unknown log level "verbose"/);
    expect(() => setup({ level: "toString" as never })).toThrow(/unknown log level/);
  });

  it("adds the fields of child loggers, the closest ones winning", () => {
    const { obs, logs } = setup();
    obs.logger.child({ a: 1, b: 1 }).child({ b: 2 }).info("x", { c: 3 });
    expect(logs[0]).toMatchObject({ a: 1, b: 2, c: 3 });
  });

  it("does not let fields replace the ones of the record", () => {
    const { obs, logs } = setup();
    obs.logger.info("x", { level: "fatal", traceId: "fake", time: 0 });
    expect(logs[0]).toMatchObject({ level: "info", level_: "fatal", traceId_: "fake", time_: 0 });
    expect(logs[0]).not.toHaveProperty("traceId");
  });

  it("keeps the message, the stack, the cause and the properties of errors", () => {
    const { obs, logs } = setup();
    const error = Object.assign(new TypeError("boom", { cause: new Error("root") }), { code: 42 });
    obs.logger.error("direct", error);
    obs.logger.error("field", { err: error, orderId: 7 });
    for (const line of logs) {
      expect(line.err).toMatchObject({
        name: "TypeError",
        message: "boom",
        code: 42,
        stack: expect.stringContaining("logger.test"),
        cause: { message: "root" },
      });
    }
    expect(logs[1]).toHaveProperty("orderId", 7);
  });

  it("survives anything it is given", () => {
    const { obs, logs } = setup();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    obs.logger.info("x", {
      cyclic,
      proxy,
      big: 10n,
      nan: NaN,
      fn: () => 1,
      date: new Date(0),
      badDate: new Date(NaN),
      map: new Map([["k", 1]]),
      set: new Set([1]),
      bytes: new Uint8Array(3),
      get broken() {
        throw new Error("no");
      },
      toJson: {
        toJSON() {
          throw new Error("no");
        },
      },
    });
    obs.logger.info("proxy", proxy as never);
    obs.logger.info("null", null as never);
    expect(JSON.parse(JSON.stringify(logs[0]))).toMatchObject({
      cyclic: { self: "[Circular]" },
      proxy: "[Unreadable]",
      big: "10",
      nan: "NaN",
      date: "1970-01-01T00:00:00.000Z",
      badDate: null,
      map: { k: 1 },
      set: [1],
      bytes: "[Binary 3 bytes]",
      broken: "[Unreadable]",
      toJson: "[Unreadable]",
    });
    expect(logs.map((line) => line.message)).toEqual(["x", "proxy", "null"]);
  });

  it("bounds the size of a line", () => {
    const { obs, logs } = setup();
    let deep: unknown = "end";
    for (let i = 0; i < 50; i++) deep = { deep };
    obs.logger.info("x", {
      text: "x".repeat(1_000_000),
      list: Array.from({ length: 5_000 }, (_, i) => i),
      wide: Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i])),
      deep,
    });
    expect(JSON.stringify(logs[0]).length).toBeLessThan(20_000);
    expect(logs[0]?.list).toHaveLength(101);
    expect(JSON.stringify(logs[0])).toContain("[Truncated]");
  });

  it("does not let a failing sink affect the others", () => {
    const seen: string[] = [];
    const { obs } = setup({
      sinks: [
        () => {
          throw new Error("disk full");
        },
        (record) => seen.push(record.message),
      ],
    });
    expect(() => obs.logger.info("x")).not.toThrow();
    expect(seen).toEqual(["x"]);
  });
});

describe("redaction", () => {
  it("hides well-known secrets, at any depth and in any case", () => {
    const { obs, logs } = setup();
    obs.logger.info("x", {
      password: "p1",
      user: { access_token: "t1", "Set-Cookie": "c1", stripeSecretKey: "k1" },
      list: [{ authorization: "a1" }],
      headers: new Headers({ authorization: "h1" }),
      map: new Map([["apiKey", "m1"]]),
      tokenCount: 12,
      hasPassword: true,
      email: "a@b.c",
    });
    const line = JSON.stringify(logs[0]);
    for (const secret of ["p1", "t1", "c1", "k1", "a1", "h1", "m1"]) {
      expect(line).not.toContain(`"${secret}"`);
    }
    expect(logs[0]).toMatchObject({ tokenCount: 12, hasPassword: true, email: "a@b.c" });
  });

  it("recognises secrets inside messages and errors", () => {
    const { obs, logs } = setup();
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    obs.logger.error(`failed with Bearer ${jwt}`, new Error("postgres://bob:hunter2@db/shop"));
    obs.logger.info("card 4242 4242 4242 4242, order 1234567890123456");
    obs.logger.info("GET /reset?token=s3cr3t&page=2");
    const lines = JSON.stringify(logs);
    for (const secret of [jwt, "hunter2", "4242 4242", "s3cr3t"]) {
      expect(lines).not.toContain(secret);
    }
    expect(lines).toContain("1234567890123456");
    expect(lines).toContain("page=2");
  });

  it("can be adjusted", () => {
    const { obs, logs } = setup({
      redact: { fields: ["e-mail"], allowFields: ["pin"], detectValues: false },
    });
    obs.logger.info("Bearer abcdefghijkl", { eMail: "a@b.c", pin: "map-pin" });
    expect(logs[0]).toMatchObject({
      message: "Bearer abcdefghijkl",
      eMail: "[REDACTED]",
      pin: "map-pin",
    });
  });
});

describe("consoleSink", () => {
  function spy() {
    const lines: Array<[string, string]> = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((line: string) => {
        lines.push([method, line]);
      });
    }
    return lines;
  }

  it("writes one JSON line with the matching method", () => {
    const lines = spy();
    const { obs } = setup({ sinks: [consoleSink()] });
    obs.logger.info("a\nb");
    obs.logger.warn("w");
    obs.logger.fatal("f");
    expect(lines.map(([method]) => method)).toEqual(["log", "warn", "error"]);
    expect(lines[0]?.[1]).not.toContain("\n");
    expect(JSON.parse(lines[0]?.[1] ?? "")).toMatchObject({ level: "info", message: "a\nb" });
  });

  it("can rename fields", () => {
    const lines = spy();
    const format = ({ level, ...rest }: LogRecord) => ({ severity: level.toUpperCase(), ...rest });
    setup({ sinks: [consoleSink({ format })] }).obs.logger.info("x");
    expect(JSON.parse(lines[0]?.[1] ?? "")).toMatchObject({ severity: "INFO", message: "x" });
  });

  it("is readable in development and JSON elsewhere", () => {
    const lines = spy();
    vi.stubEnv("NODE_ENV", "development");
    const dev = createObservability({ serviceName: "shop" });
    dev.logger.debug("hello", { a: 1 });
    dev.logger.error("bad", new Error("boom"));
    expect(lines[0]?.[1]).toMatch(/^\d\d:\d\d:\d\d\.\d{3} DEBUG hello \{"a":1\}$/);
    expect(lines[1]?.[1]).toContain("Error: boom\n    at ");

    vi.stubEnv("NODE_ENV", "production");
    const prod = createObservability({ serviceName: "shop" });
    prod.logger.debug("hidden");
    prod.logger.info("shown");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2]?.[1] ?? "")).toMatchObject({ environment: "production" });
  });
});

describe("otelLogSink", () => {
  it("maps records to the OpenTelemetry log model", () => {
    startSdk();
    const emit = vi.fn();
    const { obs } = setup({ sinks: [otelLogSink({ emit })] });
    obs.span("s", () => obs.logger.error("bad", { err: new TypeError("boom"), orderId: 7 }));
    expect(emit).toHaveBeenCalledWith({
      timestamp: expect.any(Number),
      severityNumber: 17,
      severityText: "ERROR",
      body: "bad",
      attributes: {
        orderId: 7,
        "exception.type": "TypeError",
        "exception.message": "boom",
        "exception.stacktrace": expect.any(String),
      },
    });
  });
});

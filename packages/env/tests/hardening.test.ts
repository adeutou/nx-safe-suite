import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as z3 from "zod/v3";
import { createEnv } from "../src/create-env";
import { EnvValidationError } from "../src/errors";
import { redact } from "../src/secrets";

/** Runs createEnv in throw mode and returns its errors as { KEY: messages }. */
function errorsOf(options: Parameters<typeof createEnv>[0]): Record<string, string[]> {
  try {
    createEnv({ ...options, onValidationError: "throw" });
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
    return Object.fromEntries(error.fieldErrors.map((f) => [f.key, f.messages]));
  }
  return {};
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("required variables", () => {
  const server = { A: z.string(), B: z.string(), C: z.string() };

  it("distinguishes missing from empty, and rejects both", () => {
    expect(errorsOf({ server, runtimeEnv: { B: "", C: "  " } })).toEqual({
      A: ["Required, but not set"],
      B: ["Required, but set to an empty value"],
      C: ["Required, but set to an empty value"],
    });
  });

  it("lets empty values fall back to optional() and default()", () => {
    const env = createEnv({
      server: { A: z.string().optional(), PORT: z.coerce.number().default(3000) },
      runtimeEnv: { A: "", PORT: "" },
    });
    expect(env).toEqual({ PORT: 3000 });
  });

  it("can keep empty strings", () => {
    const options = { server: { A: z.string() }, runtimeEnv: { A: "" } };
    expect(createEnv({ ...options, emptyStringAsUndefined: false }).A).toBe("");
  });
});

describe("server/client separation", () => {
  const secret = "s3cr3t-value-123";
  const options = {
    server: { API_SECRET: z.string() },
    client: { NEXT_PUBLIC_URL: z.string() },
    runtimeEnv: { API_SECRET: secret, NEXT_PUBLIC_URL: "https://x.test" },
  };

  it("rejects server keys carrying the public prefix", () => {
    expect(() => createEnv({ server: { NEXT_PUBLIC_X: z.string() }, runtimeEnv: {} })).toThrow(
      /exposed to the browser/,
    );
  });

  it("rejects a key declared in two sections", () => {
    const X = z.string();
    expect(() => createEnv({ server: { X }, shared: { X }, runtimeEnv: { X: "a" } })).toThrow(
      /more than one section: X/,
    );
  });

  it("rejects server keys in clientEnv", () => {
    const clientEnv = { NEXT_PUBLIC_URL: "https://x.test", API_SECRET: secret };
    expect(() => createEnv({ ...options, clientEnv })).toThrow(/clientEnv.*API_SECRET/);
  });

  it.each([false, true])("in the browser, hides server values (skipValidation: %s)", (skip) => {
    vi.stubGlobal("window", {});
    const env = createEnv({ ...options, skipValidation: skip });
    expect(env.NEXT_PUBLIC_URL).toBe("https://x.test");
    expect(() => env.API_SECRET).toThrow(/API_SECRET.*browser/);
    expect(JSON.stringify(env)).not.toContain(secret);
    expect(Object.keys(env)).toEqual(["NEXT_PUBLIC_URL"]);
    expect(Object.isFrozen(env)).toBe(true);
  });

  it("reads clientEnv when process.env is empty, as in a browser bundle", () => {
    vi.stubGlobal("window", {});
    const env = createEnv({
      ...options,
      runtimeEnv: {},
      clientEnv: { NEXT_PUBLIC_URL: "https://inlined.test" },
    });
    expect(env.NEXT_PUBLIC_URL).toBe("https://inlined.test");
  });

  it("isServer overrides detection, e.g. under jsdom", () => {
    vi.stubGlobal("window", {});
    expect(createEnv({ ...options, isServer: true }).API_SECRET).toBe(secret);
  });

  it("checks separation even when validation is skipped", () => {
    const client = { API_URL: z.string() };
    expect(() => createEnv({ client, runtimeEnv: {}, skipValidation: true })).toThrow(
      /prefix|start/,
    );
  });
});

describe("secrets in client variables", () => {
  it.each([
    "NEXT_PUBLIC_API_SECRET",
    "NEXT_PUBLIC_DB_PASSWORD",
    "NEXT_PUBLIC_STRIPE_SECRET_KEY",
    "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_DATABASE_URL",
  ])("rejects the name %s unless allowed", (key) => {
    const options = { client: { [key]: z.string() }, runtimeEnv: { [key]: "x" } };
    expect(() => createEnv(options)).toThrow(/look like secrets/);
    expect(createEnv({ ...options, allowedPublicKeys: [key] })[key]).toBe("x");
  });

  it.each([
    "NEXT_PUBLIC_FIREBASE_API_KEY",
    "NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN",
    "NEXT_PUBLIC_SENTRY_DSN",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SECRETARY_EMAIL",
  ])("accepts the public name %s", (key) => {
    expect(createEnv({ client: { [key]: z.string() }, runtimeEnv: { [key]: "x" } })[key]).toBe("x");
  });

  const jwt = (role: string) =>
    [
      "eyJhbGciOiJIUzI1NiJ9",
      Buffer.from(JSON.stringify({ role })).toString("base64url"),
      "c2ln",
    ].join(".");
  const body = "a1B2c3D4e5F6g7H8i9J0k1L2";

  // Split so that secret scanners don't flag this file.
  it.each([
    ["sk_" + "live_" + body],
    ["sk-" + "proj-" + body],
    ["gh" + "p_" + body],
    ["xox" + "b-" + body],
    ["AKIA" + "ABCDEFGHIJKLMNOP"],
    ["-----BEGIN " + "PRIVATE KEY-----\n" + body],
    ["postgres://admin:hunter22@db.test/app"],
    [jwt("service_role")],
  ])("rejects a secret value without printing it (%#)", (value) => {
    const X = "NEXT_PUBLIC_X";
    const errors = errorsOf({ client: { [X]: z.string() }, runtimeEnv: { [X]: value } });
    expect(errors[X]?.[0]).toMatch(/looks like/);
    expect(errors[X]?.[0]).not.toContain(value);
  });

  it.each([
    ["pk_live_" + body],
    ["AIza" + body],
    ["https://key@o1.ingest.sentry.io/1"],
    ["https://api.test:8443/a@b"],
    [jwt("anon")],
  ])("accepts the public value %s", (value) => {
    const X = "NEXT_PUBLIC_X";
    expect(errorsOf({ client: { [X]: z.string() }, runtimeEnv: { [X]: value } })).toEqual({});
  });

  it("rejects a copy of a server secret, not of an ordinary server value", () => {
    const schemas = (name: string) => ({
      server: { [name]: z.string() },
      client: { NEXT_PUBLIC_X: z.string() },
      runtimeEnv: { [name]: "same-value-1", NEXT_PUBLIC_X: "same-value-1" },
    });
    expect(errorsOf(schemas("API_SECRET")).NEXT_PUBLIC_X?.[0]).toMatch(/server secret API_SECRET/);
    expect(errorsOf(schemas("SITE_NAME"))).toEqual({});
  });
});

describe("environments", () => {
  const options = (NODE_ENV?: string) => ({
    server: { DATABASE_URL: z.string().url() },
    defaults: {
      development: { DATABASE_URL: "postgres://localhost/dev" },
      test: { DATABASE_URL: "postgres://localhost/test" },
    },
    runtimeEnv: { NODE_ENV },
  });

  it("uses the defaults of the current environment", () => {
    expect(createEnv(options("development")).DATABASE_URL).toBe("postgres://localhost/dev");
    expect(createEnv(options("test")).DATABASE_URL).toBe("postgres://localhost/test");
    expect(createEnv({ ...options("production"), environment: "test" }).DATABASE_URL).toMatch(
      /test$/,
    );
  });

  it.each(["production", "staging"])("never falls back in %s", (name) => {
    expect(errorsOf(options(name))).toEqual({ DATABASE_URL: ["Required, but not set"] });
  });

  it("prefers real values and validates defaults", () => {
    const real = { NODE_ENV: "test", DATABASE_URL: "postgres://real/db" };
    expect(createEnv({ ...options(), runtimeEnv: real }).DATABASE_URL).toBe("postgres://real/db");
    const invalid = { ...options("test"), defaults: { test: { DATABASE_URL: "nope" } } };
    expect(errorsOf(invalid)).toHaveProperty("DATABASE_URL");
  });
});

describe("errors never disclose values", () => {
  const secret = "hunter2-super-secret-value";

  it("redacts messages that embed the value", () => {
    const errors = errorsOf({
      server: {
        CUSTOM: z.string().refine(() => false, { error: (issue) => `bad value ${issue.input}` }),
        // Zod 3 enum messages quote what they received.
        ZOD3: z3.enum(["a", "b"]) as never,
        SHORT: z3.enum(["a", "b"]) as never,
        JSON: z.string().transform((value) => JSON.parse(value)),
        EXCERPT: z.string().superRefine((value, ctx) => {
          ctx.addIssue({ code: "custom", message: `starts with ${value.slice(0, 12)}…` });
        }),
      },
      runtimeEnv: { CUSTOM: secret, ZOD3: secret, SHORT: "pw", JSON: secret, EXCERPT: secret },
    });
    expect(Object.keys(errors)).toEqual(["CUSTOM", "ZOD3", "SHORT", "JSON", "EXCERPT"]);
    const output = JSON.stringify(errors);
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("'pw'");
    expect(errors.JSON?.[0]).toContain("SyntaxError");
  });

  it("keeps useful messages intact", () => {
    expect(redact("expected at least 10 characters", "1")).toBe("expected at least 10 characters");
    expect(redact("Invalid URL", "not-a-url")).toBe("Invalid URL");
  });

  it("prints a report without values", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const server = { ZOD3: z3.enum(["a", "b"]) as never };
    expect(() => createEnv({ server, runtimeEnv: { ZOD3: secret } })).toThrow("exit");
    expect(log.mock.calls[0]?.[0]).toContain("ZOD3");
    expect(log.mock.calls[0]?.[0]).not.toContain(secret);
  });

  it("throws instead of exiting where there is no process.exit", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("process", { env: {} });
    expect(() => createEnv({ server: { A: z.string() }, runtimeEnv: {} })).toThrow(
      EnvValidationError,
    );
  });
});

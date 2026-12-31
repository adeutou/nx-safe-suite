import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  auditContextFromHeaders,
  createAuditLog,
  diffChanges,
  HttpTransport,
  parseTraceparent,
  PrismaTransport,
  verifyAuditTrail,
} from "../src/index";
import type { AuditEntry, AuditTransport, CreateAuditLogOptions } from "../src/index";

function setup(options: Partial<CreateAuditLogOptions> = {}) {
  const entries: AuditEntry[] = [];
  const transport: AuditTransport = {
    async send(entry) {
      entries.push(entry);
    },
  };
  return { entries, audit: createAuditLog({ transports: [transport], ...options }) };
}

const SECRET = "0123456789abcdef0123456789abcdef";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

afterEach(() => vi.restoreAllMocks());

describe("correlation and trace IDs", () => {
  it("gives every entry a unique id and keeps an explicit one", async () => {
    const { audit, entries } = setup();
    await audit.log({ action: "a" });
    await audit.log({ action: "b" });
    await audit.log({ action: "c", id: "evt_1" });
    expect(entries[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entries[0]?.id).not.toBe(entries[1]?.id);
    expect(entries[2]?.id).toBe("evt_1");
  });

  it("reads them from headers", () => {
    const context = auditContextFromHeaders(
      new Headers({
        "x-request-id": "req-1",
        traceparent: `00-${TRACE}-${SPAN}-01`,
        "user-agent": "UA",
      }),
    );
    expect(context).toEqual({
      correlationId: "req-1",
      traceId: TRACE,
      spanId: SPAN,
      actor: { userAgent: "UA" },
    });
  });

  it("ignores malformed values", () => {
    for (const header of [
      null,
      "",
      "garbage",
      `ff-${TRACE}-${SPAN}-01`,
      `00-${"0".repeat(32)}-${SPAN}-01`,
      `00-${TRACE}-${"0".repeat(16)}-01`,
      `00-${TRACE}-${SPAN}-01-extra`,
    ]) {
      expect(parseTraceparent(header)).toBeUndefined();
    }
    const id = (value: string) =>
      auditContextFromHeaders({ get: (n) => (n === "x-correlation-id" ? value : null) })
        .correlationId;
    expect(id("ok_1")).toBe("ok_1");
    expect(id("a\nforged log line")).toBeUndefined();
    expect(id("x".repeat(129))).toBeUndefined();
  });

  it("only trusts the IP added by declared proxies", () => {
    const headers = new Headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 10.0.0.1" });
    expect(auditContextFromHeaders(headers).actor).toBeUndefined();
    expect(auditContextFromHeaders(headers, { trustedProxies: 1 }).actor?.ip).toBe("10.0.0.1");
    expect(auditContextFromHeaders(headers, { trustedProxies: 2 }).actor?.ip).toBe("1.2.3.4");
    expect(auditContextFromHeaders(headers, { trustedProxies: 9 }).actor).toBeUndefined();
  });

  it("applies context, then child, then entry", async () => {
    const { audit, entries } = setup({
      context: async () => ({ correlationId: "ctx", traceId: TRACE, spanId: SPAN }),
    });
    const child = audit.child({ correlationId: "job" });
    await audit.log({ action: "a" });
    await child.log({ action: "b", correlationId: undefined });
    await child.log({ action: "c", correlationId: "own" });
    expect(entries.map((e) => e.correlationId)).toEqual(["ctx", "job", "own"]);
    expect(entries.every((e) => e.traceId === TRACE)).toBe(true);
  });

  it("still records the entry when the context fails", async () => {
    const onError = vi.fn();
    const { audit, entries } = setup({
      onError,
      context: () => {
        throw new Error("no request");
      },
    });
    await audit.log({ action: "a" });
    expect(entries).toHaveLength(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain("no request");
  });
});

describe("actor identity", () => {
  const context = () => ({
    actor: { id: "admin", role: "admin", tenantId: "t1", ip: "1.1.1.1" },
  });

  it("completes the actor from the context", async () => {
    const { audit, entries } = setup({ context });
    await audit.log({ action: "a" });
    await audit.log({ action: "a", actor: { id: "admin", name: "Ada" } });
    expect(entries[0]?.actor).toEqual(context().actor);
    expect(entries[1]?.actor).toEqual({ ...context().actor, name: "Ada" });
  });

  it("never gives one actor the role or tenant of another", async () => {
    const { audit, entries } = setup({ context });
    await audit.log({ action: "a", actor: { id: "bob" } });
    await audit.log({ action: "a", actor: { type: "system" } });
    expect(entries[0]?.actor).toEqual({ id: "bob", ip: "1.1.1.1" });
    expect(entries[1]?.actor).toEqual({ type: "system", ip: "1.1.1.1" });
  });

  it("requireActor refuses unidentified entries", async () => {
    const { audit, entries } = setup({ requireActor: true });
    await expect(audit.log({ action: "a" })).rejects.toThrow("does not identify its actor");
    await expect(audit.log({ action: "a", actor: { id: "", name: "x" } })).rejects.toThrow();
    expect(entries).toHaveLength(0);
    await audit.log({ action: "a", actor: { type: "system" } });
    await audit.log({ action: "a", actor: { id: "u1" } });
    expect(entries).toHaveLength(2);
  });

  it("requireActor with silent reports but keeps the entry", async () => {
    const onError = vi.fn();
    const { audit, entries } = setup({ requireActor: true, silent: true, onError });
    await audit.log({ action: "a" });
    expect(entries).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("change history", () => {
  it("lists only what differs", () => {
    expect(
      diffChanges(
        { role: "user", name: "Ada", address: { city: "Paris", zip: "1" }, tags: ["a"], old: 1 },
        { role: "admin", name: "Ada", address: { city: "Lyon", zip: "1" }, tags: ["a", "b"], x: 2 },
      ),
    ).toEqual([
      { path: "role", op: "changed", before: "user", after: "admin" },
      { path: "address.city", op: "changed", before: "Paris", after: "Lyon" },
      { path: "tags", op: "changed", before: ["a"], after: ["a", "b"] },
      { path: "old", op: "removed", before: 1 },
      { path: "x", op: "added", after: 2 },
    ]);
  });

  it("handles creation, deletion, dates and prototype-named keys", () => {
    expect(diffChanges(null, { a: 1 })).toEqual([{ path: "a", op: "added", after: 1 }]);
    expect(diffChanges({ a: 1 }, null)).toEqual([{ path: "a", op: "removed", before: 1 }]);
    expect(diffChanges({ d: new Date(0) }, { d: new Date(0) })).toEqual([]);
    expect(diffChanges({ d: new Date(0) }, { d: new Date(1) })).toHaveLength(1);
    expect(diffChanges({}, { constructor: "x" })).toEqual([
      { path: "constructor", op: "added", after: "x" },
    ]);
  });

  it("shows that a sensitive field changed without its values", async () => {
    const { audit, entries } = setup({ sensitiveFields: ["email"] });
    await audit.log({
      action: "user.update",
      changes: {
        before: { password: "old", resetToken: "tok", contact: { email: "a@x.io" }, n: 1 },
        after: { password: "new", resetToken: null, contact: { email: "b@x.io" }, n: 1 },
      },
    });
    expect(entries[0]?.changes).toEqual([
      { path: "password", op: "changed", before: "[REDACTED]", after: "[REDACTED]" },
      { path: "resetToken", op: "changed", before: "[REDACTED]", after: "[REDACTED]" },
      { path: "contact.email", op: "changed", before: "[REDACTED]", after: "[REDACTED]" },
    ]);
  });

  it("masks inside added objects and in ready-made changes", async () => {
    const { audit, entries } = setup();
    await audit.log({ action: "a", changes: { after: { auth: { password: "p", login: "l" } } } });
    await audit.log({
      action: "b",
      changes: [{ path: "user.apiKey", op: "changed", before: "k1", after: "k2" }],
    });
    expect(JSON.stringify(entries)).not.toMatch(/"p"|k1|k2/);
    expect(entries[0]?.changes?.[0]?.after).toEqual({ password: "[REDACTED]", login: "l" });
  });
});

describe("automatic masking", () => {
  it("masks well-known secrets without configuration", async () => {
    const { audit, entries } = setup();
    const secrets = {
      password: "s1",
      user_password: "s1",
      passwordHash: "s1",
      accessToken: "s1",
      "x-api-key": "s1",
      clientSecret: "s1",
      Authorization: "s1",
      sessionId: "s1",
      cvv: 123,
      card_number: "s1",
    };
    await audit.log({ action: "a", payload: { nested: [secrets] }, extra: secrets, token: "s1" });
    expect(JSON.stringify(entries[0])).not.toMatch(/s1"|123,/);
  });

  it("leaves harmless lookalikes readable", async () => {
    const { audit, entries } = setup();
    const payload = {
      tokenCount: 12,
      cookieConsent: true,
      hasPassword: true,
      pinned: "yes",
      author: "Ada",
      orderId: "1234567890123456",
      note: "task-force-alpha-0123456789 basic plan",
    };
    await audit.log({ action: "a", payload, resource: { type: "token", id: "42" } });
    expect(entries[0]?.payload).toEqual(payload);
    expect(entries[0]?.resource).toEqual({ type: "token", id: "42" });
  });

  it("recognises secrets by their format", async () => {
    const { audit, entries } = setup();
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    await audit.log({
      action: "a",
      payload: {
        a: `got ${jwt} here`,
        b: "Bearer abcdef123456",
        c: "card 4242 4242 4242 4242 ok",
        d: "postgres://app:hunter2@db/x",
        e: "https://x.io/cb?reset_token=abc123&page=2",
        f: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
        g: "ghp_0123456789abcdefghij0123456789",
      },
      error: new Error("bad password for postgres://app:hunter2@db/x"),
    });
    expect(entries[0]?.payload).toEqual({
      a: "got [REDACTED] here",
      b: "Bearer [REDACTED]",
      c: "card [REDACTED] ok",
      d: "postgres://[REDACTED]@db/x",
      e: "https://x.io/cb?reset_token=[REDACTED]&page=2",
      f: "[REDACTED]",
      g: "[REDACTED]",
    });
    expect(JSON.stringify(entries[0])).not.toContain("hunter2");
  });

  it("can be tuned or disabled", async () => {
    const tuned = setup({ masking: { allowFields: ["pin"] }, sensitiveFields: ["credit_card"] });
    await tuned.audit.log({ action: "a", payload: { pin: 1, pwd: "x", creditCard: "y" } });
    expect(tuned.entries[0]?.payload).toEqual({
      pin: 1,
      pwd: "[REDACTED]",
      creditCard: "[REDACTED]",
    });
    const off = setup({ masking: { defaults: false, detectValues: false } });
    const payload = { password: "x", v: "Bearer abcdef123456" };
    await off.audit.log({ action: "a", payload });
    expect(off.entries[0]?.payload).toEqual(payload);
  });

  it("survives values that JSON cannot represent", async () => {
    const { audit, entries } = setup();
    const cyclic: Record<string, unknown> = { password: "x" };
    cyclic.self = cyclic;
    const shared = { n: 1 };
    await audit.log({
      action: "b",
      payload: {
        cyclic,
        shared: [shared, shared],
        date: new Date(0),
        big: 10n,
        map: new Map([["secret", "x"]]),
        set: new Set([1]),
        bytes: new Uint8Array(3),
        fn: () => 1,
        nan: NaN,
        text: "a\0b\uD800c😀",
        get broken(): never {
          throw new Error("nope");
        },
      },
    });
    expect(entries[0]?.payload).toEqual({
      cyclic: { password: "[REDACTED]", self: "[Circular]" },
      shared: [{ n: 1 }, { n: 1 }],
      date: "1970-01-01T00:00:00.000Z",
      big: "10",
      map: { secret: "[REDACTED]" },
      set: [1],
      bytes: "[Binary 3 bytes]",
      nan: null,
      text: "a\uFFFDb\uFFFDc😀",
      broken: "[Unreadable]",
    });
  });

  it("handles hostile strings quickly", async () => {
    const { audit } = setup();
    const start = performance.now();
    for (const chunk of ["eyJ", "eyJaaaaaa-", "://a:", "?a", "1 ", "-----BEGIN ", "Bearer "]) {
      await audit.log({ action: "a", payload: { s: chunk.repeat(200_000 / chunk.length) } });
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("retention", () => {
  it("sets expiresAt by action, first matching rule first", async () => {
    const { audit, entries } = setup({
      retention: {
        days: 30,
        rules: [
          { action: "auth.login", days: 1 },
          { action: "auth.*", days: 7 },
          { action: "invoice.*", days: null },
        ],
      },
    });
    const timestamp = "2026-01-01T00:00:00Z";
    for (const action of ["auth.login", "auth.logout", "invoice.pay", "authx"]) {
      await audit.log({ action, timestamp, expiresAt: "1999-01-01" });
    }
    expect(entries.map((e) => e.expiresAt)).toEqual([
      "2026-01-02T00:00:00.000Z",
      "2026-01-08T00:00:00.000Z",
      undefined,
      "2026-01-31T00:00:00.000Z",
    ]);
  });

  it("rejects invalid durations", () => {
    for (const days of [0, -1, NaN]) {
      expect(() => setup({ retention: { days } })).toThrow("positive number of days");
    }
  });

  it("purges through the transports", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 3 });
    const transport = new PrismaTransport({ model: { create: vi.fn(), deleteMany } });
    const now = new Date(5);
    expect(await setup({ transports: [transport] }).audit.purgeExpired(now)).toBe(3);
    expect(deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
    await expect(setup().audit.purgeExpired()).rejects.toThrow("supports purging");
  });
});

describe("tamper protection", () => {
  async function trail(count = 5, options: Partial<CreateAuditLogOptions> = {}) {
    const { audit, entries } = setup({ integrity: { secret: SECRET }, ...options });
    await Promise.all(
      Array.from({ length: count }, (_, n) => audit.log({ action: "a", payload: { n, z: null } })),
    );
    return { audit, entries: entries.map((e) => structuredClone(e)) };
  }
  const issues = async (entries: AuditEntry[]) =>
    (await verifyAuditTrail(entries, { secret: SECRET })).issues.map((i) => i.type);

  it("freezes entries deeply, so transports cannot affect each other", async () => {
    const good: AuditEntry[] = [];
    const audit = createAuditLog({
      silent: true,
      onError: () => undefined,
      transports: [
        {
          async send(entry) {
            (entry.payload as Record<string, unknown>).n = 99;
          },
        },
        { send: async (entry) => void good.push(entry) },
      ],
    });
    await audit.log({ action: "a", payload: { n: 1 } });
    expect(good[0]?.payload).toEqual({ n: 1 });
  });

  it("records the state at the time of the call", async () => {
    const { audit, entries } = setup();
    const payload = { n: 1 };
    const logged = audit.log({ action: "a", payload });
    payload.n = 2;
    await logged;
    expect(entries[0]?.payload).toEqual({ n: 1 });
    expect(Object.isFrozen(payload)).toBe(false);
  });

  it("verifies an intact trail, in any order, with concurrent calls", async () => {
    const { entries } = await trail(20);
    const report = await verifyAuditTrail(entries.reverse(), { secret: SECRET });
    expect(report).toMatchObject({ valid: true, issues: [] });
    expect(report.chains).toMatchObject([{ firstSeq: 1, lastSeq: 20, count: 20 }]);
  });

  it("detects modified, removed, duplicated, forged and unsigned entries", async () => {
    const { entries } = await trail();
    const edit = (index: number, patch: object) =>
      entries.map((e, i) => (i === index ? { ...e, ...patch } : e));

    expect(await issues(edit(2, { action: "b" }))).toEqual(["modified"]);
    expect(await issues(edit(2, { payload: { n: 2 } }))).toEqual(["modified"]);
    expect(await issues(edit(2, { note: "added" }))).toEqual(["modified"]);
    expect(await issues(edit(2, { expiresAt: "2000-01-01T00:00:00.000Z" }))).toEqual(["modified"]);
    expect(await issues(entries.filter((_, i) => i !== 2))).toEqual(["missing"]);
    expect(await issues([...entries, entries[2]!])).toEqual(["duplicate"]);
    expect(await issues(edit(2, { integrity: undefined }))).toEqual(["unsigned", "missing"]);

    // Renumbering to hide a removal breaks the signature too.
    const renumbered = entries
      .filter((_, i) => i !== 2)
      .map((e, i) => ({ ...e, integrity: { ...e.integrity!, seq: i + 1 } }));
    expect(await issues(renumbered)).toContain("modified");
  });

  it("callers cannot provide a signature", async () => {
    const { audit, entries } = setup();
    await audit.log({ action: "a", integrity: { hash: "x" } });
    expect(entries[0]).not.toHaveProperty("integrity");
  });

  it("supports key rotation", async () => {
    const old = await trail(2, { integrity: { secret: SECRET, keyId: "k1" } });
    const next = await trail(2, { integrity: { secret: SECRET.toUpperCase(), keyId: "k2" } });
    const all = [...old.entries, ...next.entries];
    const secret = { k1: SECRET, k2: SECRET.toUpperCase() };
    expect((await verifyAuditTrail(all, { secret })).valid).toBe(true);
    const report = await verifyAuditTrail(all, { secret: { k2: secret.k2 } });
    expect(report.issues.map((i) => i.type)).toEqual(["unknown-key", "unknown-key"]);
  });

  it("stays valid after a purge with several retention periods", async () => {
    const { audit, entries } = setup({
      integrity: { secret: SECRET },
      retention: { days: 100, rules: [{ action: "short", days: 1 }] },
    });
    const start = Date.parse("2026-01-01T00:00:00Z");
    for (let day = 0; day < 6; day++) {
      const timestamp = new Date(start + day * 86_400_000).toISOString();
      await audit.log({ action: day % 2 ? "short" : "long", timestamp });
    }
    const now = "2026-01-05T12:00:00.000Z";
    const kept = entries.filter((e) => e.expiresAt! >= now);
    expect(kept).toHaveLength(4);
    const report = await verifyAuditTrail(kept, { secret: SECRET });
    expect(report.valid).toBe(true);
    expect(report.chains.map((c) => c.firstSeq).sort()).toEqual([1, 3]);
  });

  it("survives a database round trip", async () => {
    const rows: Record<string, unknown>[] = [];
    const model = {
      create: async ({ data }: { data: Record<string, unknown> }) => rows.push(data),
    };
    const { audit } = setup({
      transports: [new PrismaTransport({ model })],
      integrity: { secret: SECRET },
      retention: { days: 1 },
    });
    await audit.log({
      action: "a",
      timestamp: "2026-01-01T02:00:00+02:00",
      payload: { b: 1, a: 2 },
    });
    expect(rows[0]?.timestamp).toBeInstanceOf(Date);
    // Absent columns come back as null, and jsonb reorders keys.
    const row = { ...rows[0], correlationId: null, actor: null, payload: { a: 2, b: 1 } };
    expect((await verifyAuditTrail([row], { secret: SECRET })).issues).toEqual([]);
  });

  it("rejects a short secret without revealing it", () => {
    expect(() => setup({ integrity: { secret: "hunter2" } })).toThrow(
      /^(?!.*hunter2).*at least 32/,
    );
  });
});

describe("failures", () => {
  it("handles transports that throw synchronously", async () => {
    const { entries } = setup();
    const bad = {
      send() {
        throw new Error("sync");
      },
    } as unknown as AuditTransport;
    const good: AuditTransport = { send: async (e) => void entries.push(e) };
    const audit = createAuditLog({ transports: [bad, good] });
    await expect(audit.log({ action: "a" })).rejects.toThrow("1 audit transport(s) failed: sync");
    expect(entries).toHaveLength(1);
  });

  it("reports what silent hides, and survives a faulty onError", async () => {
    const bad: AuditTransport = { send: () => Promise.reject(new Error("down")) };
    const console_ = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await createAuditLog({ transports: [bad], silent: true }).log({ action: "a" });
    expect(console_.mock.calls[0]?.[0]).toContain("down");

    const onError = vi.fn(() => {
      throw new Error("handler");
    });
    await createAuditLog({ transports: [bad], silent: true, onError }).log({ action: "a" });
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ transport: bad, entry: expect.objectContaining({ action: "a" }) }),
    );
  });

  it("undefined and invalid fields do not replace defaults", async () => {
    const { audit, entries } = setup();
    await audit.log({ action: "a", timestamp: undefined, status: undefined });
    expect(entries[0]?.status).toBe("success");
    expect(Date.parse(entries[0]?.timestamp ?? "")).not.toBeNaN();
    await expect(audit.log({ action: "a", timestamp: "soon" })).rejects.toThrow("timestamp");
  });
});

describe("PrismaTransport mapping", () => {
  it("does not write new columns unless a feature is used", async () => {
    const create = vi.fn().mockResolvedValue({});
    const model = { create };
    await setup({ transports: [new PrismaTransport({ model })] }).audit.log({ action: "a" });
    const data = create.mock.calls[0]?.[0].data as Record<string, unknown>;
    expect(
      Object.keys(data)
        .filter((k) => data[k] !== undefined)
        .sort(),
    ).toEqual(["action", "status", "timestamp"]);
    const withId = new PrismaTransport({ model, includeId: true });
    await setup({ transports: [withId] }).audit.log({ action: "a", id: "x" });
    expect(create.mock.calls[1]?.[0].data.id).toBe("x");
  });
});

describe("HttpTransport", () => {
  async function withServer(
    statuses: number[],
    run: (url: string, bodies: string[]) => Promise<void>,
  ) {
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        bodies.push(body);
        const status = statuses[bodies.length - 1] ?? 200;
        if (status === 0) return; // Never answers.
        res.writeHead(status).end(`echo ${body}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("does not retry a 4xx, nor repeat the response in the error", () =>
    withServer([400], async (url, bodies) => {
      const error = await new HttpTransport({ url, retryDelayMs: 1 })
        .send({ action: "private" })
        .catch((e: unknown) => e);
      expect(bodies).toHaveLength(1);
      expect(String(error)).toContain("HTTP 400");
      expect(String(error)).not.toContain("private");
      expect(error).toMatchObject({ retryable: false });
    }));

  it("retries 5xx, 429 and timeouts", () =>
    withServer([503, 429, 0, 200], async (url, bodies) => {
      await new HttpTransport({ url, retryDelayMs: 1, timeoutMs: 1000, maxAttempts: 4 }).send({
        action: "a",
      });
      expect(bodies).toHaveLength(4);
    }));

  it("reports a timeout after the last attempt", () =>
    withServer([0], async (url) => {
      await expect(
        new HttpTransport({ url, timeoutMs: 50, maxAttempts: 1 }).send({ action: "a" }),
      ).rejects.toThrow("timed out after 50ms");
    }));
});

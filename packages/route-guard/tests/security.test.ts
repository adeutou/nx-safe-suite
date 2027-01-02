import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConflictError, ForbiddenError, UnauthorizedError, ValidationError } from "../src/errors";
import { createGuard } from "../src/guard";
import { MemoryLockStore } from "../src/lock";
import { LruRateLimiterStore, clientIpKey } from "../src/rate-limit";
import { matchesPermission } from "../src/rbac";
import type { GlobalGuardOptions, GuardUser, Permission, RouteGuardOptions } from "../src/types";

const URL_ = "https://app.test/api/orders/1";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Runs a guarded route and reports whether the handler was reached. */
async function run(
  user: unknown,
  opts: RouteGuardOptions,
  globals: GlobalGuardOptions = {},
  req = new Request(URL_),
  next?: unknown,
) {
  const handler = vi.fn(async () => new Response("ok"));
  const guard = createGuard({ getUserFromRequest: () => user as GuardUser, ...globals });
  const res = await guard.withGuard(opts, handler)(req, next);
  return { status: res.status, called: handler.mock.calls.length > 0, res };
}

const DENIED = { status: 403, called: false };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("matchesPermission()", () => {
  it.each([
    ["posts:read", "posts:read", true],
    ["posts:*", "posts:delete", true],
    ["*:read", "users:read", true],
    ["*:*", "users:delete", true],
    ["posts:read", "posts:write", false],
    ["posts:*", "posts-admin:read", false],
    ["post:read", "posts:read", false],
    ["POSTS:READ", "posts:read", false],
    ["*", "posts:read", false],
    ["posts", "posts:read", false],
    ["po*:read", "posts:read", false],
    ["posts:read:extra", "posts:read", false],
    ["posts:read\n", "posts:read", false],
    [" posts:read", "posts:read", false],
    ["posts:.*", "posts:read", false],
    ["posts:*", "posts:*", false],
  ])("grant %j on %j → %s", (granted, required, expected) => {
    expect(matchesPermission(granted, required)).toBe(expected);
  });
});

describe("permissions", () => {
  const rolePermissions: Record<string, Permission[]> = { editor: ["posts:*"] };

  it("accepts permissions held directly or through a role", async () => {
    const opts = { permissions: ["posts:write"] as Permission[] };
    const direct = { id: "1", roles: [], permissions: ["posts:write"] };
    expect(await run(direct, opts)).toMatchObject({ status: 200, called: true });
    const viaRole = { id: "1", roles: ["editor"] };
    expect(await run(viaRole, opts, { rolePermissions })).toMatchObject({ status: 200 });
  });

  it("requires every permission of an array, one of `any`", async () => {
    const user = { id: "1", roles: [], permissions: ["posts:read"] };
    expect(await run(user, { permissions: ["posts:read", "posts:write"] })).toMatchObject(DENIED);
    expect(await run(user, { permissions: { any: ["posts:read", "posts:write"] } })).toMatchObject({
      status: 200,
    });
    expect(
      await run(user, { permissions: { all: ["posts:read"], any: ["users:read"] } }),
    ).toMatchObject(DENIED);
  });

  it("rejects malformed or empty configuration when the guard is defined", () => {
    const { withGuard } = createGuard({ getUserFromRequest: () => null });
    const define = (permissions: unknown) => () =>
      withGuard({ permissions: permissions as Permission[] }, () => new Response());
    expect(define([])).toThrow();
    expect(define({})).toThrow();
    expect(define({ any: [] })).toThrow();
    expect(define(["posts:*"])).toThrow();
    expect(define(["posts"])).toThrow();
    expect(() => createGuard({ rolePermissions: { a: ["po*:x"] } })).toThrow();
  });
});

describe("access-control bypass attempts", () => {
  it("does not match a role as a substring of a string", async () => {
    expect(await run({ id: "1", roles: "superadmin" }, { roles: ["admin"] })).toMatchObject(DENIED);
  });

  it("does not match a permission inside a string", async () => {
    const user = { id: "1", roles: [], permissions: "posts:read" };
    expect(await run(user, { permissions: ["posts:read"] })).toMatchObject(DENIED);
  });

  it.each(["constructor", "__proto__", "toString"])("ignores prototype role %s", async (role) => {
    expect(
      await run(
        { id: "1", roles: [role] },
        { permissions: ["posts:read"] },
        { rolePermissions: {} },
      ),
    ).toMatchObject(DENIED);
  });

  it("does not accept truthy non-boolean results", async () => {
    const user = { id: "1", roles: [] };
    const truthy = (() => "false") as never;
    expect(await run(user, { roles: truthy })).toMatchObject(DENIED);
    expect(await run(user, { policy: truthy })).toMatchObject(DENIED);
  });

  it("refuses to combine auth: false with access rules", () => {
    const { withGuard, withAction } = createGuard({ getUserFromRequest: () => null });
    const handler = () => new Response();
    expect(() => withGuard({ auth: false, roles: ["admin"] }, handler)).toThrow();
    expect(() => withGuard({ auth: false, permissions: ["a:b"] }, handler)).toThrow();
    expect(() => withGuard({ auth: false, policy: () => true }, handler)).toThrow();
    expect(() => withAction({ auth: false, roles: ["admin"] }, () => 1)).toThrow();
  });

  it("does not reach the handler when a rule throws", async () => {
    const handler = vi.fn(() => new Response());
    const { withGuard } = createGuard({ getUserFromRequest: () => ({ id: "1", roles: [] }) });
    const policy = () => {
      throw new Error("db down");
    };
    await expect(withGuard({ policy }, handler)(new Request(URL_))).rejects.toThrow("db down");
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not disclose the required roles to the client, but tells the hook", async () => {
    const user = { id: "u-1", roles: [] };
    const { res } = await run(user, { roles: ["secret-role"] });
    expect(await res.text()).not.toMatch(/secret-role|u-1/);

    const onForbidden = vi.fn(() => new Response(null, { status: 403 }));
    await run(user, { roles: ["secret-role"] }, { onForbidden });
    expect(onForbidden).toHaveBeenCalledWith(
      expect.stringContaining("secret-role"),
      expect.any(Request),
    );
  });
});

describe("policies (ABAC)", () => {
  const opts = {
    body: z.object({ ownerId: z.string() }),
    params: z.object({ id: z.coerce.number() }),
  };
  const user = { id: "u-1", roles: [] };

  it("receives validated input and awaited params", async () => {
    const policy = vi.fn((c: any) => c.body.ownerId === c.user.id && c.params.id === 7);
    const next = { params: Promise.resolve({ id: "7" }) };
    expect(await run(user, { ...opts, policy }, {}, post({ ownerId: "u-1" }), next)).toMatchObject({
      status: 200,
    });
    expect(await run(user, { ...opts, policy }, {}, post({ ownerId: "u-2" }), next)).toMatchObject(
      DENIED,
    );
  });

  it("requires every policy and never runs on invalid input", async () => {
    expect(await run(user, { policy: [() => true, async () => false] })).toMatchObject(DENIED);
    const policy = vi.fn(() => true);
    const next = { params: { id: "7" } };
    expect(await run(user, { ...opts, policy }, {}, post({}), next)).toMatchObject({
      status: 422,
      called: false,
    });
    expect(policy).not.toHaveBeenCalled();
  });
});

describe("input validation", () => {
  const user = { id: "1", roles: [] };
  const body = z.object({ name: z.string() });

  it("authorizes before reading the body", async () => {
    const req = post("{ not json");
    expect(await run(null, { body }, {}, req)).toMatchObject({ status: 401 });
    expect(req.bodyUsed).toBe(false);
    expect(await run(user, { body }, {}, post("{ not json"))).toMatchObject({
      status: 400,
      called: false,
    });
  });

  it("rejects non-JSON media types, including look-alikes", async () => {
    for (const type of ["text/plain", "text/plain; x=application/json"]) {
      const req = post({ name: "a" }, { "Content-Type": type });
      expect(await run(user, { body }, {}, req)).toMatchObject({ status: 415, called: false });
    }
    const req = post({ name: "a" }, { "Content-Type": "application/merge-patch+json" });
    expect(await run(user, { body }, {}, req)).toMatchObject({ status: 200 });
  });

  it("refuses large bodies, whether or not their size is announced", async () => {
    const text = JSON.stringify({ name: "x".repeat(2000) });
    const limits = { body, maxBodyBytes: 1000 };
    const denied = { status: 413, called: false };
    const { res, ...result } = await run(user, limits, {}, post(text));
    expect(result).toEqual(denied);
    expect(await res.json()).toMatchObject({ status: 413, code: "CONTENT_TOO_LARGE" });
    expect(await run(user, limits, {}, post("{}", { "Content-Length": "5000" }))).toMatchObject(
      denied,
    );
    expect(await run(user, { body }, { maxBodyBytes: 1000 }, post(text))).toMatchObject(denied);

    // The route wins over the default, and the limit itself is allowed.
    const exact = { body, maxBodyBytes: text.length };
    expect(await run(user, exact, { maxBodyBytes: 1000 }, post(text))).toMatchObject({
      status: 200,
    });
    const big = post({ name: "x".repeat(1024 * 1024) });
    expect(await run(user, { body }, {}, big)).toMatchObject(denied);
  });

  it("counts bytes and decodes characters split between chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ name: "é€😀" }));
    const send = () =>
      new Request(URL_, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
    const { withGuard } = createGuard({ getUserFromRequest: () => user });
    const echo = (maxBodyBytes: number) =>
      withGuard({ body, maxBodyBytes }, (_req, ctx) => new Response(ctx.body.name))(send());
    expect(await (await echo(bytes.length)).text()).toBe("é€😀");
    expect((await echo(bytes.length - 1)).status).toBe(413);
  });

  it("refuses a limit that would not limit anything", () => {
    expect(() => createGuard({ maxBodyBytes: Number(undefined) })).toThrow(/maxBodyBytes/);
    const { withGuard } = createGuard({});
    expect(() => withGuard({ maxBodyBytes: -1 }, () => new Response())).toThrow(/maxBodyBytes/);
  });

  it("lists 100 problems at most", async () => {
    const tags = z.object({ tags: z.array(z.string()) });
    const { res } = await run(user, { body: tags }, {}, post({ tags: Array(5000).fill(1) }));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { errors: unknown[] }).errors).toHaveLength(100);
  });

  it("does not collapse duplicated query parameters", async () => {
    const query = z.object({ id: z.string() });
    const req = new Request(`${URL_}?id=mine&id=theirs`);
    expect(await run(user, { query }, {}, req)).toMatchObject({ status: 422, called: false });
  });
});

describe("JWT", () => {
  const secret = "a-secret-that-is-at-least-32-bytes-long";
  const bytes = (s: string) => new TextEncoder().encode(s);
  const sign = (claims: Record<string, unknown>, key: Uint8Array = bytes(secret)) =>
    new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(key);

  async function call(token: string, jwt: GlobalGuardOptions["jwt"] = { secret }) {
    const { withGuard } = createGuard({ jwt });
    const route = withGuard({ permissions: ["posts:read"] }, () => new Response("ok"));
    return (await route(new Request(URL_, { headers: { Authorization: `Bearer ${token}` } })))
      .status;
  }

  const claims = { sub: "1", permissions: ["posts:read"] };

  it("reads permissions from a valid token", async () => {
    expect(await call(await sign(claims))).toBe(200);
    expect(await call(await sign({ sub: "1", permissions: "posts:read" }))).toBe(403);
  });

  it("rejects forged, unsigned, tampered and expired tokens", async () => {
    expect(await call(await sign(claims, bytes("another-secret-of-at-least-32-bytes!")))).toBe(401);

    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    expect(await call(`${b64({ alg: "none" })}.${b64(claims)}.`)).toBe(401);

    const [header, , signature] = (await sign({ sub: "1" })).split(".");
    expect(await call(`${header}.${b64(claims)}.${signature}`)).toBe(401);

    const expired = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(1)
      .sign(bytes(secret));
    expect(await call(expired)).toBe(401);
  });

  it("supports PEM public keys and resists algorithm confusion", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const pem = await exportSPKI(publicKey);
    const jwt = { secret: pem, algorithm: "RS256" };
    const valid = await new SignJWT(claims).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
    expect(await call(valid, jwt)).toBe(200);
    // Attacker signs with the public key used as an HMAC secret.
    expect(await call(await sign(claims, bytes(pem)), jwt)).toBe(401);
  });

  it("uses binary secrets without re-encoding them", async () => {
    const binary = new Uint8Array(32).map((_, i) => 200 + i);
    expect(await call(await sign(claims, binary), { secret: binary })).toBe(200);
  });
});

describe("rate limiting", () => {
  const user = { id: "1", roles: [] };

  it("reads the client IP from the trusted side of X-Forwarded-For", () => {
    const key = clientIpKey({ trustedProxies: 1 });
    const req = (xff: string) => new Request(URL_, { headers: { "x-forwarded-for": xff } });
    expect(key(req("spoofed-1, 9.9.9.9"))).toBe("9.9.9.9");
    expect(key(req("spoofed-2, 9.9.9.9"))).toBe("9.9.9.9");
    expect(clientIpKey({ trustedProxies: 2 })(req("9.9.9.9"))).toBe("unknown");
    expect(() => clientIpKey({ trustedProxies: 0 })).toThrow();
  });

  it("keeps counters of different limits apart", async () => {
    const store = new LruRateLimiterStore();
    const { withGuard } = createGuard({
      getUserFromRequest: () => user,
      rateLimit: { max: 100, window: "1m", store },
    });
    const lax = withGuard({}, () => new Response());
    const strict = withGuard({ rateLimit: { max: 1, window: "1m" } }, () => new Response());
    for (let i = 0; i < 5; i++) await lax(new Request(URL_));
    expect((await strict(new Request(URL_))).status).toBe(200);
    expect((await strict(new Request(URL_))).status).toBe(429);
  });

  it("fails closed by default and open on request", async () => {
    const store = { check: () => Promise.reject(new Error("redis down")) };
    const limit = { max: 1, window: "1m", store };
    await expect(run(user, { rateLimit: limit })).rejects.toThrow("redis down");
    expect(await run(user, { rateLimit: { ...limit, failOpen: true } })).toMatchObject({
      status: 200,
    });
  });
});

describe("concurrency", () => {
  function setup(store = new MemoryLockStore()) {
    const gate = deferred();
    let running = 0;
    const { withGuard } = createGuard({
      getUserFromRequest: () => ({ id: "1", roles: [] }),
      lockStore: store,
    });
    const route = withGuard(
      { query: z.object({ id: z.string() }), concurrency: { key: ({ query }) => query.id } },
      async () => {
        running++;
        await gate.promise;
        return new Response("ok");
      },
    );
    const call = (id: string) => route(new Request(`${URL_}?id=${id}`));
    return { gate, call, running: () => running };
  }

  it("lets a single request through per key, then frees the lock", async () => {
    const { gate, call, running } = setup();
    const same = Array.from({ length: 10 }, () => call("a"));
    const other = call("b");
    await vi.waitFor(() => expect(running()).toBe(2));
    gate.resolve();
    const statuses = (await Promise.all(same)).map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    expect((await other).status).toBe(200);
    expect((await call("a")).status).toBe(200);
  });

  it("frees the lock when the handler throws", async () => {
    const { withGuard } = createGuard({
      getUserFromRequest: () => ({ id: "1", roles: [] }),
      lockStore: new MemoryLockStore(),
    });
    const handler = vi
      .fn(() => new Response())
      .mockImplementationOnce(() => {
        throw new Error("boom");
      });
    const route = withGuard({ concurrency: { key: () => "k" } }, handler);
    await expect(route(new Request(URL_))).rejects.toThrow("boom");
    expect((await route(new Request(URL_))).status).toBe(200);
  });

  it("does not take the lock for a denied caller", async () => {
    const store = { acquire: vi.fn(async () => true), release: vi.fn(async () => {}) };
    const concurrency = { key: () => "k", store };
    await run({ id: "1", roles: [] }, { roles: ["admin"], concurrency });
    await run({ id: "1", roles: [] }, { policy: () => false, concurrency });
    expect(store.acquire).not.toHaveBeenCalled();
  });

  it("a stale owner cannot release the next owner's lock", async () => {
    const store = new MemoryLockStore();
    expect(await store.acquire("k", "old", 1)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(await store.acquire("k", "new", 60_000)).toBe(true);
    await store.release("k", "old");
    expect(await store.acquire("k", "third", 60_000)).toBe(false);
  });
});

describe("Server Actions", () => {
  const input = z.strictObject({ title: z.string().min(2), tags: z.array(z.string()).optional() });

  it("authenticates and rate-limits using the real headers", async () => {
    let headers = new Headers({ authorization: "alice", cookie: "s=1", "x-real-ip": "1.1.1.1" });
    const { withAction } = createGuard({
      actionHeaders: async () => headers,
      getUserFromRequest: (req) =>
        req.headers.get("cookie") ? { id: req.headers.get("authorization")!, roles: [] } : null,
      rateLimit: { max: 1, window: "1m", store: new LruRateLimiterStore() },
    });
    const action = withAction({}, ({ user }) => user.id);
    expect(await action(undefined)).toBe("alice");
    await expect(action(undefined)).rejects.toMatchObject({ statusCode: 429 });

    headers = new Headers({ "x-real-ip": "2.2.2.2" });
    await expect(action(undefined)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("validates objects and FormData before running", async () => {
    const run = vi.fn((ctx: { input: z.infer<typeof input> }) => ctx.input);
    const { withAction } = createGuard({ getUserFromRequest: () => ({ id: "1", roles: [] }) });
    const action = withAction({ input }, run);

    await expect(action({ title: "x" })).rejects.toBeInstanceOf(ValidationError);
    await expect(action({ title: "ok", admin: true } as never)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(run).not.toHaveBeenCalled();

    const form = new FormData();
    form.append("$ACTION_ID_abc", "");
    form.append("title", "hello");
    form.append("tags", "a");
    form.append("tags", "b");
    expect(await action(form)).toEqual({ title: "hello", tags: ["a", "b"] });
  });

  it("enforces permissions, policies and concurrency", async () => {
    const { withAction } = createGuard({
      getUserFromRequest: () => ({ id: "1", roles: [] }),
      lockStore: new MemoryLockStore(),
    });
    const denied = withAction({ permissions: ["posts:write"] }, () => 1);
    await expect(denied(undefined)).rejects.toBeInstanceOf(ForbiddenError);

    const owner = withAction(
      { input, policy: ({ user, input }) => input.title === user.id },
      () => 1,
    );
    await expect(owner({ title: "someone-else" })).rejects.toBeInstanceOf(ForbiddenError);

    const gate = deferred();
    const slow = withAction({ concurrency: { key: ({ user }) => user.id } }, () => gate.promise);
    const first = slow(undefined);
    await expect(slow(undefined)).rejects.toBeInstanceOf(ConflictError);
    gate.resolve();
    await first;
  });
});

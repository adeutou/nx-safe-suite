import { createClient } from "@supabase/supabase-js";
import { betterAuth as createBetterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { admin, organization } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { authJs, AuthProviderError, betterAuth, clerk, createAuth, supabase } from "../src/index";

describe("betterAuth", () => {
  async function setup(cookieCache = false) {
    const names = ["user", "session", "account", "verification"];
    const tables = [...names, "organization", "member", "invitation"];
    const db: Record<string, any[]> = Object.fromEntries(tables.map((name) => [name, []]));
    const instance = createBetterAuth({
      baseURL: "http://localhost:3000",
      secret: "a-secret-that-is-only-for-tests-0123456789",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      session: { cookieCache: { enabled: cookieCache, maxAge: 300 } },
      plugins: [admin(), organization()],
    });
    /** Signs up, and returns the headers of the next requests. */
    async function signUp(email: string) {
      const response = await instance.api.signUpEmail({
        body: { email, password: "password1234", name: "Ada" },
        asResponse: true,
      });
      return cookies(response);
    }
    return { db, instance, signUp };
  }

  function cookies(response: Response, previous?: Headers) {
    const jar = new Map(
      (previous?.get("cookie") ?? "")
        .split("; ")
        .filter(Boolean)
        .map((pair) => [pair.slice(0, pair.indexOf("=")), pair]),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!;
      jar.set(pair.slice(0, pair.indexOf("=")), pair);
    }
    return new Headers({ cookie: [...jar.values()].join("; "), origin: "http://localhost:3000" });
  }

  it("reads the session of the real library", async () => {
    const { db, instance, signUp } = await setup();
    const headers = await signUp("ada@example.com");
    const auth = createAuth({ provider: betterAuth(instance) });
    const session = await auth.getSession(headers);
    expect(session).toMatchObject({
      provider: "better-auth",
      sessionId: expect.any(String),
      expiresAt: expect.any(Date),
      user: { email: "ada@example.com", emailVerified: false, name: "Ada", roles: ["user"] },
    });
    // The type comes from the library.
    expect(session!.raw.user.email.length).toBeGreaterThan(0);
    db.user![0].role = "admin,editor";
    expect((await auth.getUser(headers))?.roles).toEqual(["admin", "editor"]);
    expect(await auth.getUser(new Headers())).toBeNull();
    const forged = new Headers({ cookie: `${headers.get("cookie")}x` });
    expect(await auth.getUser(forged)).toBeNull();
    db.session!.length = 0;
    expect(await auth.getUser(headers)).toBeNull();
  });

  it("reads the active organization and the impersonation", async () => {
    const { db, instance, signUp } = await setup();
    const auth = createAuth({ provider: betterAuth(instance) });
    const staff = await signUp("staff@example.com");
    await signUp("ada@example.com");
    const [boss, ada] = db.user!;
    boss.role = "admin";
    const created = await instance.api.createOrganization({
      headers: staff,
      body: { name: "Acme", slug: "acme" },
    });
    expect(await auth.getUser(staff)).toMatchObject({ organizationId: created!.id });
    const response = await instance.api.impersonateUser({
      headers: staff,
      body: { userId: ada.id },
      asResponse: true,
    });
    const headers = cookies(response, staff);
    expect(await auth.getUser(headers)).toMatchObject({ id: ada.id, impersonatedBy: boss.id });
    expect(await auth.getActor(headers)).toMatchObject({ impersonatedBy: { id: boss.id } });
  });

  it("refuses a revoked session at once with `fresh`", async () => {
    const { db, instance, signUp } = await setup(true);
    const headers = await signUp("ada@example.com");
    db.session!.length = 0;
    const cached = createAuth({ provider: betterAuth(instance) });
    expect(await cached.getUser(headers)).toMatchObject({ email: "ada@example.com" });
    const fresh = createAuth({ provider: betterAuth(instance, { fresh: true }) });
    expect(await fresh.getUser(headers)).toBeNull();
  });
});

describe("authJs", () => {
  const read = (session: unknown) =>
    createAuth({ provider: authJs(async () => session as any) }).getSession();

  it("reads a session", async () => {
    const expires = new Date(Date.now() + 60_000).toISOString();
    const raw = { expires, user: { id: "1", email: "a@b.c", name: null, role: "admin" } };
    expect(await read(raw)).toEqual({
      provider: "auth.js",
      user: { id: "1", email: "a@b.c", roles: ["admin"] },
      expiresAt: new Date(expires),
      raw,
    });
    expect((await read({ user: { id: 7, roles: ["a", 1], permissions: ["p:r"] } }))?.user).toEqual({
      id: "7",
      roles: ["a"],
      permissions: ["p:r"],
    });
    expect(await read(null)).toBeNull();
  });

  it("does not take a configuration error for a session", async () => {
    const message = "There was a problem with the server configuration.";
    await expect(read({ message })).rejects.toThrow(AuthProviderError);
    await expect(read({})).rejects.toThrow(/no user/);
  });

  it("explains how to add the ID, or takes it elsewhere", async () => {
    await expect(read({ user: { email: "a@b.c" } })).rejects.toThrow(/session.user.id = token.sub/);
    const provider = authJs(async () => ({ user: { email: "a@b.c" } }), {
      id: (session) => session.user.email,
    });
    expect(await createAuth({ provider }).getUser()).toMatchObject({ id: "a@b.c" });
  });
});

describe("clerk", () => {
  it("keeps the roles of organizations apart", async () => {
    const provider = clerk(async () => ({
      userId: "user_1",
      sessionId: "sess_1",
      orgId: "org_1",
      orgRole: "org:admin",
      orgPermissions: ["org:invoices:create", "org:sys_memberships:manage"],
      actor: { sub: "user_2" },
    }));
    expect(await createAuth({ provider }).getSession()).toMatchObject({
      sessionId: "sess_1",
      user: {
        id: "user_1",
        roles: ["org:admin"],
        permissions: ["org.invoices:create", "org.sys_memberships:manage"],
        organizationId: "org_1",
        impersonatedBy: "user_2",
      },
    });
  });

  it("reads users without organization, and visitors", async () => {
    const read = (userId: string | null) =>
      createAuth({
        provider: clerk(async () => ({ userId, orgId: null, orgRole: undefined, actor: null })),
      }).getUser();
    expect(await read("user_1")).toEqual({ id: "user_1", roles: [] });
    expect(await read(null)).toBeNull();
  });
});

describe("supabase", () => {
  /** The real client, in front of a fake server. */
  function setup(answer: () => Response | Promise<Response>, token: string | null = "t") {
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => answer());
    const client = createClient("http://supabase.test", "key", {
      auth: { persistSession: false, autoRefreshToken: false },
      // Unused, but Node.js 20 has no WebSocket.
      realtime: { transport: class {} as never },
      global: { fetch: fetch as never, headers: token ? { Authorization: `Bearer ${token}` } : {} },
    });
    return { fetch, auth: createAuth({ provider: supabase(() => client) }) };
  }

  it("trusts `app_metadata` only", async () => {
    const { auth, fetch } = setup(() =>
      Response.json({
        id: "1",
        role: "authenticated",
        email: "a@b.c",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { provider: "email", roles: ["editor"] },
        user_metadata: { full_name: "Ada", role: "admin", roles: ["admin"] },
      }),
    );
    expect(await auth.getUser()).toEqual({
      id: "1",
      roles: ["editor"],
      email: "a@b.c",
      emailVerified: true,
      name: "Ada",
    });
    expect(String(fetch.mock.calls[0]![0])).toBe("http://supabase.test/auth/v1/user");
  });

  it("tells visitors from outages", async () => {
    const ok = () => Response.json({});
    expect(await setup(ok, null).auth.getUser()).toBeNull();
    const refused = setup(() => Response.json({ code: "bad_jwt" }, { status: 403 }));
    expect(await refused.auth.getUser()).toBeNull();
    const failures = [
      () => Response.json({}, { status: 500 }),
      () => Response.json({}, { status: 503 }),
      () => Response.json({}, { status: 429 }),
      () => Promise.reject(new TypeError("fetch failed")),
    ];
    for (const failure of failures) {
      await expect(setup(failure).auth.getUser()).rejects.toThrow(AuthProviderError);
    }
  });
});

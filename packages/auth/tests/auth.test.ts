import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { AuthProviderError, createAuth, firstOf, UnauthenticatedError } from "../src/index";
import type { AuthProvider, AuthUser, ProviderSession } from "../src/index";

const ada: AuthUser = { id: "1", roles: ["admin"] };

/** Signed in with the header `x-user`. */
function fake(name = "fake", session: Partial<ProviderSession<{ plan: string }>> = {}) {
  const provider: AuthProvider<{ plan: string }> = {
    name,
    authenticate: async ({ headers }) =>
      headers.get("x-user") === name ? { user: ada, raw: { plan: "pro" }, ...session } : null,
  };
  return provider;
}

const signedIn = (name = "fake") => new Headers({ "x-user": name });

describe("createAuth", () => {
  it("reads a request, headers, or the current request", async () => {
    const auth = createAuth({ provider: fake(), headers: async () => signedIn() });
    const session = { user: ada, provider: "fake", raw: { plan: "pro" } };
    expect(await auth.getSession()).toEqual(session);
    expect(await auth.getSession(signedIn())).toEqual(session);
    expect(await auth.getUser(new Request("http://a.b", { headers: signedIn() }))).toEqual(ada);
    // What is given wins over the current request.
    expect(await auth.getUser(new Headers())).toBeNull();
    expect(await auth.getUser(new Request("http://a.b"))).toBeNull();
  });

  it("requires a user", async () => {
    const auth = createAuth({ provider: fake() });
    expect(await auth.requireUser(signedIn())).toEqual(ada);
    const error = await auth.requireUser(new Headers()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnauthenticatedError);
    expect(error).toMatchObject({ status: 401 });
  });

  it("explains missing headers, unless the provider does not need them", async () => {
    await expect(createAuth({ provider: fake() }).getUser()).rejects.toThrow(/next\/headers/);
    const ambient: AuthProvider = {
      name: "a",
      ambient: true,
      authenticate: async () => ({ user: ada, raw: null }),
    };
    expect(await createAuth({ provider: ambient }).getUser()).toEqual(ada);
  });

  it("completes the user with their type, or refuses them", async () => {
    const auth = createAuth({
      provider: fake(),
      mapUser: async (user, { raw }) =>
        user.id === "1" ? { ...user, roles: ["owner"], plan: raw.plan } : null,
    });
    const user = await auth.requireUser(signedIn());
    expectTypeOf(user.plan).toEqualTypeOf<string>();
    expect(user).toEqual({ id: "1", roles: ["owner"], plan: "pro" });
    const suspended = createAuth({ provider: fake(), mapUser: () => null });
    expect(await suspended.getSession(signedIn())).toBeNull();
  });

  it("refuses expired sessions", async () => {
    const at = (ms: number) =>
      createAuth({ provider: fake("fake", { expiresAt: new Date(Date.now() + ms) }) });
    expect(await at(-1000).getUser(signedIn())).toBeNull();
    expect(await at(60_000).getUser(signedIn())).toEqual(ada);
  });

  it("does not take an outage for a visitor", async () => {
    const broken: AuthProvider = {
      name: "broken",
      authenticate: () => Promise.reject(new AuthProviderError("broken", "down")),
    };
    const auth = createAuth({ provider: broken });
    for (const read of [auth.getUser, auth.requireUser, auth.getSession, auth.getActor]) {
      await expect(read(new Headers())).rejects.toThrow("broken: down");
    }
    // Next.js controls the rendering with such errors.
    const control = Object.assign(new Error("dynamic"), { digest: "DYNAMIC_SERVER_USAGE" });
    const dynamic = createAuth({ provider: fake(), headers: () => Promise.reject(control) });
    expect(await dynamic.getUser().catch((e: unknown) => e)).toBe(control);
  });

  it("refuses users that would be dangerous", async () => {
    for (const user of [
      { id: "", roles: [] },
      { id: undefined, roles: [] },
      { id: "1", roles: "superadmin" },
      { id: "1" },
    ]) {
      const bad = user as unknown as AuthUser;
      const direct = createAuth({ provider: fake("fake", { user: bad }) });
      await expect(direct.getUser(signedIn())).rejects.toThrow(/ID|list/);
      const mapped = createAuth({ provider: fake(), mapUser: () => bad });
      await expect(mapped.getUser(signedIn())).rejects.toThrow(/mapUser/);
    }
  });

  it("reads the current user once with `cache`", async () => {
    const provider = fake();
    const authenticate = vi.spyOn(provider, "authenticate");
    const auth = createAuth({
      provider,
      headers: signedIn,
      cache: (fn) => {
        let result: unknown;
        return ((...args: unknown[]) => (result ??= fn(...args))) as typeof fn;
      },
    });
    await Promise.all([auth.getUser(), auth.requireUser(), auth.getSession(), auth.getActor()]);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(await auth.getUser(new Headers())).toBeNull();
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("describes the actor for the audit log", async () => {
    const user = { id: "1", roles: ["a", "b"], organizationId: "o", impersonatedBy: "s" };
    const auth = createAuth({ provider: fake("fake", { user }) });
    expect(await auth.getActor(signedIn())).toEqual({
      type: "user",
      id: "1",
      role: "a,b",
      tenantId: "o",
      impersonatedBy: { id: "s" },
    });
    expect(await auth.getActor(new Headers())).toEqual({ type: "anonymous" });
    const simple = createAuth({ provider: fake("fake", { user: { id: "1", roles: [] } }) });
    expect(await simple.getActor(signedIn())).toEqual({ type: "user", id: "1" });
  });
});

describe("firstOf", () => {
  it("uses the first provider that finds a session, and names it", async () => {
    const auth = createAuth({ provider: firstOf(fake("a"), firstOf(fake("b"), fake("c"))) });
    for (const name of ["a", "b", "c"]) {
      expect(await auth.getSession(signedIn(name))).toMatchObject({ provider: name });
    }
    expect(await auth.getSession(signedIn("d"))).toBeNull();
    expect(() => firstOf()).toThrow(/at least one/);
  });

  it("does not hide a provider that fails, and asks for headers if one needs them", async () => {
    const broken: AuthProvider = {
      name: "broken",
      ambient: true,
      authenticate: () => Promise.reject(new Error("down")),
    };
    const auth = createAuth({ provider: firstOf(broken, fake()) });
    await expect(auth.getUser(signedIn())).rejects.toThrow("down");
    await expect(auth.getUser()).rejects.toThrow(/next\/headers/);
  });
});

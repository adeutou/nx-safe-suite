import { UnauthenticatedError } from "./errors";
import type { AuthProvider, AuthSession, AuthUser } from "./types";

/** A `Request`, or its headers. Defaults to the current request. */
export type AuthInput = Request | Headers;

export interface AuthOptions<Raw, User extends AuthUser> {
  /** E.g. `betterAuth(auth)`. */
  provider: AuthProvider<Raw>;
  /**
   * Pass `headers` from "next/headers", to read the user without giving a request. Not
   * needed by the providers that find it by themselves.
   */
  headers?: () => HeadersInit | Promise<HeadersInit>;
  /**
   * Completes the user, e.g. with roles from your database. Return null to refuse them,
   * e.g. if their account is suspended.
   */
  mapUser?: (user: AuthUser, session: AuthSession<Raw>) => User | null | Promise<User | null>;
  /**
   * Pass `cache` from "react", so that the components of a page read the user once.
   */
  cache?: <Fn extends (...args: any[]) => any>(fn: Fn) => Fn;
}

/** The person to record in `@nx-safe-suite/audit-log`. */
export type AuthActor =
  | { type: "anonymous" }
  | {
      type: "user";
      id: string;
      role?: string;
      tenantId?: string;
      impersonatedBy?: { id: string };
    };

export interface Auth<Raw, User extends AuthUser> {
  /** The session, or null if nobody is signed in. Throws if the provider cannot tell. */
  getSession(input?: AuthInput): Promise<AuthSession<Raw, User> | null>;
  /**
   * The user, or null if nobody is signed in. Can be given as `getUserFromRequest` to
   * `@nx-safe-suite/route-guard`.
   */
  getUser(input?: AuthInput): Promise<User | null>;
  /** @throws {UnauthenticatedError} If nobody is signed in. */
  requireUser(input?: AuthInput): Promise<User>;
  getActor(input?: AuthInput): Promise<AuthActor>;
}

function checkUser(user: AuthUser, owner: string): void {
  if (typeof user.id !== "string" || user.id === "") {
    throw new Error(`${owner} returned a user without an ID.`);
  }
  // A text would be dangerous: "superadmin".includes("admin") is true.
  if (!Array.isArray(user.roles)) throw new Error(`${owner} must return \`roles\` as a list.`);
}

/**
 * Reads the current user in the same way for every provider.
 *
 * @example
 * export const { getUser, requireUser } = createAuth({
 *   provider: betterAuth(auth),
 *   headers,
 * });
 */
export function createAuth<Raw, User extends AuthUser = AuthUser>(
  options: AuthOptions<Raw, User>,
): Auth<Raw, User> {
  const { provider, mapUser } = options;

  async function resolve(input?: AuthInput): Promise<AuthSession<Raw, User> | null> {
    let headers: Headers;
    if (input) headers = "headers" in input ? input.headers : input;
    else if (options.headers) headers = new Headers(await options.headers());
    else if (provider.ambient) headers = new Headers();
    else {
      throw new Error(
        "createAuth: pass `headers` from next/headers to createAuth(), or give the request.",
      );
    }

    // Errors go through as they are: Next.js uses some to control the rendering.
    const found = await provider.authenticate({ headers });
    if (!found) return null;
    if (found.expiresAt && found.expiresAt.getTime() <= Date.now()) return null;
    const session: AuthSession<Raw> = { ...found, provider: found.provider ?? provider.name };
    checkUser(session.user, session.provider);
    if (!mapUser) return session as AuthSession<Raw, User>;

    const user = await mapUser(session.user, session);
    if (!user) return null;
    checkUser(user, "mapUser");
    return { ...session, user };
  }

  const current = options.cache ? options.cache(() => resolve()) : () => resolve();
  const getSession = (input?: AuthInput) => (input ? resolve(input) : current());
  const getUser = async (input?: AuthInput) => (await getSession(input))?.user ?? null;

  return {
    getSession,
    getUser,
    async requireUser(input) {
      const user = await getUser(input);
      if (!user) throw new UnauthenticatedError();
      return user;
    },
    async getActor(input) {
      const user = await getUser(input);
      if (!user) return { type: "anonymous" };
      const { id, roles, organizationId, impersonatedBy } = user;
      return {
        type: "user",
        id,
        ...(roles.length > 0 ? { role: roles.join(",") } : {}),
        ...(organizationId ? { tenantId: organizationId } : {}),
        ...(impersonatedBy ? { impersonatedBy: { id: impersonatedBy } } : {}),
      };
    },
  };
}

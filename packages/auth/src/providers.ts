import { AuthProviderError } from "./errors";
import { compact, date, idOf, list, record, rolesOf, text } from "./read";
import type { AuthProvider } from "./types";

type Resolved<T> = NonNullable<Awaited<T>>;

export interface BetterAuthOptions {
  /**
   * Reads the session in the database even if Better Auth keeps a copy in a cookie
   * (`cookieCache`), so that a revoked session is refused at once.
   */
  fresh?: boolean;
}

/**
 * Better Auth. Reads the roles of its `admin` plugin and the active organization of its
 * `organization` plugin.
 *
 * @example
 * betterAuth(auth) // what betterAuth({ ... }) returned
 */
export function betterAuth<Get extends (context: any) => Promise<any>>(
  auth: { api: { getSession: Get } },
  options: BetterAuthOptions = {},
): AuthProvider<Resolved<ReturnType<Get>>> {
  return {
    name: "better-auth",
    async authenticate({ headers }) {
      const raw = (await auth.api.getSession({
        headers,
        ...(options.fresh ? { query: { disableCookieCache: true } } : {}),
      })) as Resolved<ReturnType<Get>> | null;
      if (!raw) return null;
      const user = record(record(raw).user);
      const session = record(record(raw).session);
      return compact({
        user: compact({
          id: idOf(user.id)!,
          roles: rolesOf(user),
          email: text(user.email),
          emailVerified: typeof user.emailVerified === "boolean" ? user.emailVerified : undefined,
          name: text(user.name),
          image: text(user.image),
          organizationId: idOf(session.activeOrganizationId),
          impersonatedBy: idOf(session.impersonatedBy),
        }),
        sessionId: idOf(session.id),
        expiresAt: date(session.expiresAt),
        raw,
      });
    },
  };
}

export interface AuthJsOptions<Raw> {
  /** Where to find the ID. Defaults to `session.user.id`. */
  id?: (session: Raw) => string | undefined;
}

/**
 * Auth.js 5, or NextAuth.js 4. It finds the current request by itself.
 *
 * @example
 * authJs(auth) // version 5
 * authJs(() => getServerSession(authOptions)) // version 4
 */
export function authJs<Raw>(
  getSession: () => Promise<Raw | null>,
  options: AuthJsOptions<Raw> = {},
): AuthProvider<Raw> {
  return {
    name: "auth.js",
    ambient: true,
    async authenticate() {
      const raw = await getSession();
      if (!raw) return null;
      const session = record(raw);
      // Some versions return `{ message }` when their configuration is wrong. It is
      // truthy, so it must not pass for a session.
      if (!session.user) {
        throw new AuthProviderError("auth.js", "the session has no user. Check its configuration.");
      }
      const user = record(session.user);
      const id = options.id ? options.id(raw) : idOf(user.id);
      if (!id) {
        throw new AuthProviderError(
          "auth.js",
          "the session has no user ID. Add it in the `session` callback: " +
            "session.user.id = token.sub",
        );
      }
      return compact({
        user: compact({
          id,
          roles: rolesOf(user),
          permissions: user.permissions === undefined ? undefined : list(user.permissions),
          email: text(user.email),
          name: text(user.name),
          image: text(user.image),
        }),
        expiresAt: date(session.expires),
        raw,
      });
    },
  };
}

/** What is used from the result of `auth()` of Clerk. */
export interface ClerkAuth {
  userId: string | null;
  sessionId?: string | null;
  orgId?: string | null;
  orgRole?: string | null;
  orgPermissions?: string[] | null;
  actor?: unknown;
}

/**
 * Clerk. It finds the current request by itself.
 *
 * Roles and permissions of Clerk belong to an organization, and whoever creates one is
 * its administrator. They keep a mark of it, not to be taken for those of your whole
 * application: the role `org:admin`, and the permission `org.invoices:create` for
 * `org:invoices:create`.
 *
 * @example
 * clerk(auth) // from "@clerk/nextjs/server"
 */
export function clerk<Raw extends ClerkAuth>(auth: () => Promise<Raw>): AuthProvider<Raw> {
  return {
    name: "clerk",
    ambient: true,
    async authenticate() {
      const raw = await auth();
      if (!raw.userId) return null;
      const role = text(raw.orgRole);
      return compact({
        user: compact({
          id: raw.userId,
          roles: role ? [role.startsWith("org:") ? role : `org:${role}`] : [],
          permissions: raw.orgPermissions
            ? list(raw.orgPermissions).map((name) => `org.${name.replace(/^org:/, "")}`)
            : undefined,
          organizationId: text(raw.orgId),
          impersonatedBy: text(record(raw.actor).sub),
        }),
        sessionId: text(raw.sessionId),
        raw,
      });
    },
  };
}

/** What is used from a client of Supabase. */
export interface SupabaseAuthClient<User> {
  auth: {
    getUser(): Promise<{ data: { user: User | null }; error: unknown }>;
  };
}

/**
 * Supabase. The user is checked by the server of Supabase, not only read in a cookie.
 * Roles come from `app_metadata`: users can change their own `user_metadata`.
 *
 * @example
 * supabase(createClient) // your function that makes a client for the current request
 */
export function supabase<User>(
  getClient: () => SupabaseAuthClient<User> | Promise<SupabaseAuthClient<User>>,
): AuthProvider<User> {
  return {
    name: "supabase",
    ambient: true,
    async authenticate() {
      const client = await getClient();
      const { data, error } = await client.auth.getUser();
      if (error) {
        const { status = 0, message } = record(error) as { status?: number; message?: string };
        // Missing, expired or revoked session. The rest is an outage.
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) return null;
        throw new AuthProviderError("supabase", message ?? "the user could not be checked.", {
          cause: error,
        });
      }
      const raw = data.user;
      if (!raw) return null;
      const user = record(raw);
      const app = record(user.app_metadata);
      const profile = record(user.user_metadata);
      return {
        user: compact({
          id: idOf(user.id)!,
          roles: rolesOf(app),
          permissions: app.permissions === undefined ? undefined : list(app.permissions),
          email: text(user.email),
          emailVerified: user.email ? Boolean(user.email_confirmed_at) : undefined,
          name: text(profile.full_name) ?? text(profile.name),
          image: text(profile.avatar_url),
        }),
        raw,
      };
    },
  };
}

type RawOf<P> = P extends AuthProvider<infer Raw> ? Raw : never;

/**
 * Tries several providers in this order, e.g. sessions for browsers, then tokens for
 * other clients. If one of them fails, the error is thrown.
 */
export function firstOf<Providers extends AuthProvider<any>[]>(
  ...providers: Providers
): AuthProvider<RawOf<Providers[number]>> {
  if (providers.length === 0) throw new Error("firstOf: give at least one provider.");
  return {
    name: providers.map(({ name }) => name).join("|"),
    ambient: providers.every(({ ambient }) => ambient),
    async authenticate(request) {
      for (const provider of providers) {
        const session = await provider.authenticate(request);
        if (session) return { ...session, provider: session.provider ?? provider.name };
      }
      return null;
    },
  };
}

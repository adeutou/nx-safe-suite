# @nx-safe-suite/auth

> One typed way to read the current user in Next.js, with adapters for Better Auth, Auth.js, Clerk, Supabase and JWT, and no required provider.

[![npm](https://img.shields.io/npm/v/@nx-safe-suite/auth)](https://www.npmjs.com/package/@nx-safe-suite/auth)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Install](#install)
- [Quick start](#quick-start)
- [Providers](#providers)
- [Roles and other data](#roles-and-other-data)
- [Several providers](#several-providers)
- [Another provider](#another-provider)
- [With the other packages](#with-the-other-packages)
- [Errors](#errors)
- [Testing](#testing)
- [Reference](#reference)

This package does not sign users in: your provider does. It reads who they are, in the same form everywhere, so that the rest of your code does not depend on the provider.

## Install

```bash
pnpm add @nx-safe-suite/auth
```

No dependencies. The adapters receive your provider and never import it. Only [`jwt`](#jwt) needs a package, `jose`.

## Quick start

```ts
// lib/session.ts
import { cache } from "react";
import { headers } from "next/headers";
import { betterAuth, createAuth } from "@nx-safe-suite/auth";
import { auth } from "./auth"; // your Better Auth instance

export const { getSession, getUser, requireUser, getActor } = createAuth({
  provider: betterAuth(auth),
  headers,
  cache, // the components of a page read the user once
});
```

```tsx
// app/account/page.tsx
import { redirect } from "next/navigation";
import { getUser } from "@/lib/session";

export default async function Account() {
  const user = await getUser();
  if (!user) redirect("/login");
  return <p>{user.email}</p>;
}
```

| Function        | Nobody is signed in           |
| --------------- | ----------------------------- |
| `getUser()`     | Returns `null`                |
| `getSession()`  | Returns `null`                |
| `requireUser()` | Throws `UnauthenticatedError` |

They work in Server Components, Server Actions and Route Handlers. With Better Auth and JWT, you can also give them a `Request` or its headers.

The user always has an `id` and a list of `roles`, which may be empty. `permissions`, `email`, `emailVerified`, `name`, `image`, `organizationId` and `impersonatedBy` are there when the provider knows them.

> Check the user in each page, action and route that needs it. A check in a layout or in the proxy (middleware) alone does not protect them.

## Providers

### Better Auth

```ts
betterAuth(auth);
betterAuth(auth, { fresh: true });
```

Reads the roles and impersonations of the `admin` plugin, and the active organization of the `organization` plugin.

If you use `cookieCache`, a revoked session stays valid until the cookie expires. `fresh: true` reads the database instead.

### Auth.js

```ts
import { auth } from "./auth"; // version 5
authJs(auth);

// Version 4
authJs(() => getServerSession(authOptions));
```

With JWT sessions, Auth.js leaves out the user ID, and the adapter throws an error that says so. Add it in your configuration, with the roles if you have some:

```ts
callbacks: {
  session({ session, token }) {
    session.user.id = token.sub!;
    return session;
  },
},
```

### Clerk

```ts
import { auth } from "@clerk/nextjs/server";
clerk(auth);
```

Roles and permissions of Clerk only apply to one organization, and **whoever creates an organization is its administrator**. The adapter keeps this visible, so that they are not taken for those of your whole application:

- the role is `org:admin`, not `admin`;
- the permission `org:invoices:create` becomes `org.invoices:create`, a form that `route-guard` accepts.

Also check that the data belongs to `user.organizationId`.

### Supabase

```ts
import { createClient } from "@/utils/supabase/server"; // makes a client for the current request
supabase(createClient);
```

The user is checked by the server of Supabase, not only read in the cookie. Roles and permissions come from `app_metadata`. Those in `user_metadata` are ignored, because users can change them.

### JWT

For the tokens of Auth0, Cognito, Entra ID, Keycloak, Okta and other OpenID Connect providers:

```bash
pnpm add jose
```

```ts
import { jwt } from "@nx-safe-suite/auth/jwt";

jwt({
  issuer: "https://example.auth0.com/",
  audience: "https://api.example.com",
  jwksUrl: "https://example.auth0.com/.well-known/jwks.json",
});
```

The token comes from the header `Authorization: Bearer`, unless you give another `token` function. Its signature, issuer, audience and expiry are always checked. Your provider lists the exact `issuer` and `jwks_uri` at `<issuer>/.well-known/openid-configuration`.

Refused tokens count as nobody being signed in. To find out why one is refused, use `onRejected: (error) => console.warn(error)`.

`route-guard` has a simpler `jwt` option of its own. Prefer this one, which requires the issuer, the audience and an expiry, and [give the user to `route-guard`](#with-the-other-packages).

For tokens signed with a shared secret (HS256), replace `jwksUrl` with `secret`, of at least 32 characters.

## Roles and other data

`mapUser` completes the user, and its result gives the type of `getUser`. Return `null` to refuse someone:

```ts
export const { getUser, requireUser } = createAuth({
  provider: betterAuth(auth),
  headers,
  cache,
  mapUser: async (user, session) => {
    const account = await db.account.findUnique({ where: { userId: user.id } });
    if (!account || account.suspended) return null;
    return { ...user, roles: account.roles, plan: account.plan };
  },
});

const user = await requireUser();
user.plan; // typed
```

`session.raw` contains what the provider returned, with its own type.

## Several providers

`firstOf` tries them in order, e.g. sessions for your site and tokens for a mobile application:

```ts
provider: firstOf(betterAuth(auth), jwt({ issuer, audience, jwksUrl })),
```

`session.provider` says which one answered. Two providers can give the same ID to different people, or different IDs to the same person: use `mapUser` to find the right account in your database. Only match accounts by email if `emailVerified` is `true`.

## Another provider

Any object with a name and an `authenticate` function is a provider:

```ts
import type { AuthProvider } from "@nx-safe-suite/auth";

const apiKeys: AuthProvider = {
  name: "api-key",
  async authenticate({ headers }) {
    const key = headers.get("x-api-key");
    const owner = key && (await findKeyOwner(key));
    return owner ? { user: { id: owner.id, roles: ["api"] }, raw: owner } : null;
  },
};
```

Return `null` when nobody is signed in, and throw when you cannot tell, e.g. if the database is down. Set `ambient: true` if it does not need the headers.

## With the other packages

**[`route-guard`](../route-guard)** checks roles and permissions with this user:

```ts
export const guard = createGuard({
  getUserFromRequest: getUser,
  actionHeaders: headers,
  rolePermissions: { admin: ["*:*"], editor: ["posts:*"] },
});
```

To refuse a sensitive action to staff who impersonate a user, add `policy: ({ user }) => !user.impersonatedBy` to the route.

**[`audit-log`](../audit-log)** records who did what, including impersonations:

```ts
const audit = createAuditLog({
  transports: [new ConsoleTransport()],
  context: async () => ({ actor: await getActor() }),
});
```

## Errors

- `UnauthenticatedError`, with `status` 401: thrown by `requireUser`.
- `AuthProviderError`, with `status` 503: the provider is not reachable or not well configured.

Other errors of the provider are thrown as they are. A failure is never turned into `null`: an outage would otherwise look like everybody being signed out.

## Testing

Replace the provider with one that always gives the same user:

```ts
const { getUser } = createAuth({
  provider: {
    name: "test",
    ambient: true,
    authenticate: async () => ({ user: { id: "1", roles: ["admin"] }, raw: null }),
  },
});
```

## Reference

`createAuth`:

| Option     | Description                                                                |
| ---------- | -------------------------------------------------------------------------- |
| `provider` | Required. See [Providers](#providers)                                      |
| `headers`  | `headers` from `next/headers`. Not needed with Auth.js, Clerk and Supabase |
| `mapUser`  | See [Roles and other data](#roles-and-other-data)                          |
| `cache`    | `cache` from `react`. It has no effect outside of Server Components        |

It returns `getSession`, `getUser`, `requireUser` and `getActor`.

Auth.js, Clerk and Supabase find the current request by themselves: a `Request` given to `getUser` is ignored.

## License

MIT

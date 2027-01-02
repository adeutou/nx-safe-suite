# @nx-safe-suite/route-guard

> Authentication, RBAC with granular permissions, attribute-based rules, distributed rate limiting, concurrency locks and Zod validation for Next.js Route Handlers and Server Actions.

[![npm version](https://img.shields.io/npm/v/@nx-safe-suite/route-guard)](https://www.npmjs.com/package/@nx-safe-suite/route-guard)
[![license](https://img.shields.io/npm/l/@nx-safe-suite/route-guard)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Quick start](#quick-start)
- [Authentication](#authentication)
- [Roles](#roles) and [permissions](#permissions)
- [Policies (ABAC)](#policies-abac)
- [Validation](#validation)
- [Distributed rate limiting](#distributed-rate-limiting)
- [Concurrent executions](#concurrent-executions)
- [Server Actions](#server-actions)
- [Error responses](#error-responses)
- [Options](#options)

## Installation

```bash
pnpm add @nx-safe-suite/route-guard zod
pnpm add jose # only for the built-in JWT authentication
```

## Quick start

```ts
// lib/guard.ts
import { headers } from "next/headers";
import { createGuard } from "@nx-safe-suite/route-guard";

export const guard = createGuard({
  jwt: { secret: process.env.JWT_SECRET! },
  actionHeaders: headers, // lets Server Actions see the caller's headers
  rolePermissions: {
    admin: ["*:*"],
    editor: ["posts:*"],
    viewer: ["posts:read"],
  },
  rateLimit: { max: 100, window: "1m" },
});
```

```ts
// app/api/posts/route.ts
export const POST = guard.withGuard(
  { permissions: ["posts:create"], body: z.object({ title: z.string().min(1) }) },
  async (req, { user, body }) => Response.json({ title: body.title, by: user.id }),
);
```

Checks run in this order, and the handler only runs if all of them pass:

| Step                     | Failure         |
| ------------------------ | --------------- |
| 1. Rate limit            | 429             |
| 2. Authentication        | 401             |
| 3. Roles and permissions | 403             |
| 4. Zod validation        | 400/413/415/422 |
| 5. Policies (ABAC)       | 403             |
| 6. Concurrency lock      | 409             |

## Authentication

Every route requires a user unless it sets `auth: false`.

Choose where this user comes from:

| You have                                                  | Use                                                                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------- |
| Better Auth, Auth.js, Clerk, Supabase or an OIDC provider | [`@nx-safe-suite/auth`](../auth), which also serves pages and the audit log |
| A new project with JWTs                                   | [`@nx-safe-suite/auth/jwt`](../auth#jwt), which is stricter                 |
| Tokens that you sign yourself, and only protected routes  | The built-in `jwt` below                                                    |
| Your own sessions                                         | `getUserFromRequest`, below                                                 |

```ts
import { getUser } from "@/lib/auth"; // from createAuth, in @nx-safe-suite/auth

createGuard({ getUserFromRequest: getUser, actionHeaders: headers });
```

**Built-in JWT.** `jwt` verifies the `Authorization: Bearer` token. The user's `id` comes from the `sub` claim, and `roles` and `permissions` from the claims of the same name.

```ts
createGuard({
  jwt: { secret: process.env.JWT_SECRET!, issuer: "https://auth.example.com", audience: "api" },
});
```

The algorithm is `HS256` by default. For `RS256`, `ES256` and similar, set `algorithm` and pass the public key in PEM format as `secret`.

It checks less than `@nx-safe-suite/auth/jwt`:

|                          | Built-in `jwt`       | `@nx-safe-suite/auth/jwt`   |
| ------------------------ | -------------------- | --------------------------- |
| Issuer and audience      | Only if you set them | Required                    |
| Token without expiry     | Accepted             | Refused                     |
| Short HS256 secret       | Accepted             | Refused below 32 characters |
| Public keys of providers | One key, in PEM      | JWKS, with key rotation     |

Always set `issuer` and `audience`, otherwise a token made for another application with the same key is accepted, and always give your tokens an `exp`.

**Your own sessions.** `getUserFromRequest` replaces JWT verification:

```ts
createGuard({
  getUserFromRequest: async (req) => {
    const session = await getSession(req.headers.get("cookie"));
    return session && { id: session.userId, roles: session.roles };
  },
});
```

Return `null` when nobody is signed in. To type additional user fields, extend `GuardUser`:

```ts
declare module "@nx-safe-suite/route-guard" {
  interface GuardUser {
    organizationId: string;
  }
}
```

## Roles

`roles: ["admin", "editor"]` accepts a user with at least one of them. `roles` can also be a function that receives the user and must return `true`. Prefer permissions when several roles share the same rights.

## Permissions

Permissions are `resource:action` pairs. A user holds those in `user.permissions` plus those of their roles in `rolePermissions`.

```ts
// All of them
guard.withGuard({ permissions: ["posts:read", "posts:write"] }, handler);

// At least one
guard.withGuard({ permissions: { any: ["posts:write", "posts:admin"] } }, handler);
```

Only grants may use `*`, as a whole segment: `posts:*`, `*:read`, `*:*`. Malformed or empty requirements throw when the route is defined.

## Policies (ABAC)

A policy compares attributes of the user, the validated input and the request. Every policy must return `true`.

```ts
export const PATCH = guard.withGuard(
  {
    permissions: ["posts:write"],
    params: z.object({ id: z.string() }),
    policy: async ({ user, params }) => {
      const post = await db.post.findUnique({ where: { id: params.id } });
      return post?.authorId === user.id;
    },
  },
  handler,
);
```

## Validation

`body`, `query` and `params` take Zod schemas, and the handler receives the typed result. A schema is needed for each part you use: without one, that value has not been checked.

- `body` must be sent as JSON (415 otherwise). Malformed JSON gives a 400.
- Query values are strings: use `z.coerce.number()` for numbers. A repeated parameter becomes an array.
- A body over 1 MB gives a 413. Change the limit with `maxBodyBytes`, for all routes or for one.
- A 422 lists the problems as `{ pointer: "/body/title", message }`, 100 at most.

Limit the length of arrays too, with `z.array(item).max(100)`: Zod reports one problem per invalid item, and a small body can hold thousands of them. This needs Zod 4.6.6 or later to work fully, since earlier versions check every item of an array that is too long.

## Distributed rate limiting

The default store is in-memory and only counts requests of one process. With several instances, use Redis; each check is a single atomic Lua script.

```ts
import { RedisRateLimiterStore, fromIoredis } from "@nx-safe-suite/route-guard";

const redis = fromIoredis(new Redis(process.env.REDIS_URL!));
// node-redis:     fromNodeRedis(client)
// @upstash/redis: pass the client directly

createGuard({ rateLimit: { max: 100, window: "1m", store: new RedisRateLimiterStore(redis) } });
```

- **Client IP.** By default the key is the first `X-Forwarded-For` entry. That is safe only if your platform overwrites the header. Behind proxies that append to it, clients can forge that entry: use `keyFrom: clientIpKey({ trustedProxies: 1 })`.
- **Counters.** Limits with the same `max` and `window` share a counter per client. Set `name` to isolate one.
- **Store outage.** The error propagates and the handler does not run. Set `failOpen: true` to let requests through instead.

## Concurrent executions

`concurrency` rejects a request while another one holds the same key, for example a double-clicked payment.

```ts
import { RedisLockStore } from "@nx-safe-suite/route-guard";

const guard = createGuard({ /* … */ lockStore: new RedisLockStore(redis) });

guard.withGuard(
  {
    params: z.object({ id: z.string() }),
    concurrency: { key: ({ params }) => `pay:${params.id}`, ttl: "30s" },
  },
  handler,
);
```

The lock is freed when the handler returns or throws. `ttl` covers crashes and is not renewed, so it must exceed the handler's longest run. This prevents overlap, not repetition: a second request sent after the first finishes will run. Keep database constraints for anything critical.

## Server Actions

```ts
"use server";

export const renamePost = guard.withAction(
  {
    permissions: ["posts:write"],
    input: z.object({ id: z.string(), title: z.string().min(1) }),
  },
  async ({ user, input }) => db.post.update({ where: { id: input.id }, data: input }),
);
```

`input` accepts an object or `FormData`. Without an `input` schema the argument is **not validated**, whatever its TypeScript type says.

Denied calls throw a `GuardError` subclass with `statusCode` and `code`. Next.js hides error details from the browser in production, so catch it in the action to show a message:

```ts
export async function rename(formData: FormData) {
  try {
    await renamePost(formData);
    return { ok: true };
  } catch (error) {
    if (error instanceof ValidationError) return { ok: false, issues: error.issues };
    if (error instanceof GuardError) return { ok: false, code: error.code };
    throw error; // includes redirect() and notFound()
  }
}
```

## Error responses

Route Handlers answer with RFC 9457 `application/problem+json`. The 403 body does not say which rule failed; the hook receives the reason. To change a response, return your own from a hook:

```ts
createGuard({
  onForbidden: (reason, req) => {
    console.warn(reason, req.url);
    return Response.json({ error: "forbidden" }, { status: 403 });
  },
});
```

The hooks are `onUnauthorized`, `onForbidden`, `onRateLimited` and `onValidationError`. They only apply to Route Handlers, since Server Actions throw instead.

A handler can also throw a `GuardError` subclass, such as `ForbiddenError`. It becomes a response that **includes its message**, without going through the hooks. Other errors are rethrown to Next.js.

## Options

### `createGuard(options)`

| Option               | Description                                                              |
| -------------------- | ------------------------------------------------------------------------ |
| `jwt`                | `{ secret, algorithm?, issuer?, audience? }`                             |
| `getUserFromRequest` | Resolves the user yourself; replaces `jwt`                               |
| `rolePermissions`    | Permissions granted by each role                                         |
| `rateLimit`          | Default limit: `{ max, window, keyFrom?, store?, name?, failOpen? }`     |
| `lockStore`          | Store for `concurrency`. In memory by default, so limited to one process |
| `maxBodyBytes`       | Largest JSON body, in bytes. 1 MB by default                             |
| `actionHeaders`      | Pass `headers` from `next/headers` for Server Actions                    |
| `on…` hooks          | See [Error responses](#error-responses)                                  |

### `withGuard(options, handler)` and `withAction(options, action)`

| Option                    | Description                                                       |
| ------------------------- | ----------------------------------------------------------------- |
| `auth`                    | `false` for public routes. Cannot be combined with the next three |
| `roles`                   | Any of these roles, or a function                                 |
| `permissions`             | All of these permissions, or `{ any }`, `{ all }`                 |
| `policy`                  | One rule or several; each must return `true`                      |
| `rateLimit`               | Replaces the default limit; `false` disables it                   |
| `concurrency`             | `{ key, ttl?, store? }`. `ttl` is `"30s"` by default              |
| `body`, `query`, `params` | Zod schemas, `withGuard` only                                     |
| `maxBodyBytes`            | Replaces the limit of `createGuard`, `withGuard` only             |
| `input`                   | Zod schema, `withAction` only                                     |

Durations are milliseconds, or strings such as `"30s"`, `"15m"`, `"1h"` or `"1d"`.

## License

MIT

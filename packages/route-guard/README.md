# @nx-safe-suite/route-guard

> Authentication, RBAC with granular permissions, attribute-based rules, distributed rate limiting, concurrency locks and Zod validation for Next.js Route Handlers and Server Actions.

Part of the [next-safe-suite](../../README.md) monorepo.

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

| Step                     | Failure     |
| ------------------------ | ----------- |
| 1. Rate limit            | 429         |
| 2. Authentication        | 401         |
| 3. Roles and permissions | 403         |
| 4. Zod validation        | 400/415/422 |
| 5. Policies (ABAC)       | 403         |
| 6. Concurrency lock      | 409         |

## Permissions

Permissions are `resource:action` pairs. A user holds those in `user.permissions` (the `permissions` claim with JWT) plus those of their roles in `rolePermissions`.

```ts
{
  permissions: ["posts:read", "posts:write"];
} // all of them
{
  permissions: {
    any: ["posts:write", "posts:admin"];
  }
} // at least one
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

The `onUnauthorized`, `onForbidden`, `onRateLimited` and `onValidationError` hooks return a `Response`, so they only apply to Route Handlers.

## License

MIT

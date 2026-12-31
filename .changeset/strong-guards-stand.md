---
"@nx-safe-suite/route-guard": minor
---

Harden access control and add distributed primitives.

**Added**

- Granular `resource:action` permissions (`permissions`, `rolePermissions`).
- Attribute-based rules (`policy`), evaluated on validated input.
- `RedisRateLimiterStore`: atomic distributed rate limiting for ioredis, node-redis and Upstash.
- `concurrency` with `MemoryLockStore` and `RedisLockStore` to reject overlapping executions (409).
- Server Actions: `input` schema (objects and `FormData`) and `actionHeaders`, which makes JWT auth and per-client rate limits work in actions.
- `clientIpKey` for apps behind proxies that append to `X-Forwarded-For`; rate-limit `name` and `failOpen`.

**Fixed**

- `roles` was silently ignored with `auth: false`; this combination now throws when the route is defined.
- A user whose `roles` is a string could match a role by substring.
- Role functions now have to return exactly `true`.
- Limits with different settings shared one counter.
- `params` validation failed on Next.js 15+, where `params` is a Promise.
- The body is no longer parsed before rate limiting and authentication.
- Binary JWT secrets were corrupted; PEM public keys are now supported.

**Changed**

- Repeated query parameters are passed to the schema as an array instead of keeping the last value.
- A body that isn't JSON returns 415 when a `body` schema is set.
- The default 403 response no longer reveals the user id or required roles; `onForbidden` still receives them.
- Denied Server Actions throw the specific error class and code instead of `ACTION_BLOCKED`, and no longer call the `on*` hooks.
- Rate-limit keys passed to custom stores are prefixed with the limit's scope.

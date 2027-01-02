# @nx-safe-suite/route-guard

## 0.4.1

### Patch Changes

- a8bdc84: The READMEs say when to use the JWT verification of `auth` rather than the one of `route-guard`, and what the latter does not check.

## 0.4.0

### Minor Changes

- ca9b1c3: JSON bodies over 1 MB are now refused with a 413, before they are parsed. If you accept larger ones, raise the limit with `maxBodyBytes`: in `createGuard` or `withGuard` for route-guard, in the options of `parseJson` for api-response.

### Patch Changes

- ca9b1c3: A validation error lists 100 problems at most. An array with thousands of invalid items could produce a response many times larger than the request.

## 0.3.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- 99e5135: Harden access control and add distributed primitives.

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

## 0.1.0

### Minor Changes

- d70c911: Initial implementation: declarative RBAC (array or function), JWT auth (jose, optional peer dep), custom getUserFromRequest override, in-memory LRU rate limiting with pluggable store interface, Zod schema validation for body/query/params, Server Action support via withAction(), and RFC 9457 error responses. 31 unit tests.

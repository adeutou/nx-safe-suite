# nx-safe-suite

> Nine independent, type-safe packages for Next.js backends: env validation, auth, route protection, API responses, caching, background jobs, webhooks, audit logs and observability.

[![CI](https://github.com/adeutou/nx-safe-suite/actions/workflows/ci.yml/badge.svg)](https://github.com/adeutou/nx-safe-suite/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[Documentation](https://adeutou.github.io/nx-safe-suite/)

## Why

Next.js gives you a powerful set of primitives (Route Handlers, Server Actions, Server Components, middleware), but very few opinions on how to use them safely and consistently at scale. Most teams end up reinventing the same nine things: environment validation, response shapes, access control, caching, audit logging, observability, background jobs, webhooks, and reading the current user.

`nx-safe-suite` is a small set of packages that solve each of those problems without locking you into a framework on top of a framework.

## Packages

### Security

Who can do what, and with which configuration.

| Package                                                | What it does                                                                                                                                     | npm                                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| [`@nx-safe-suite/env`](./packages/env)                 | Validates environment variables at startup, separates server from client ones, and detects secrets about to reach the browser                    | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/env)](https://www.npmjs.com/package/@nx-safe-suite/env)                 |
| [`@nx-safe-suite/auth`](./packages/auth)               | One typed way to read the current user, with adapters for Better Auth, Auth.js, Clerk, Supabase and JWT                                          | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/auth)](https://www.npmjs.com/package/@nx-safe-suite/auth)               |
| [`@nx-safe-suite/route-guard`](./packages/route-guard) | Authentication, roles, permissions, attribute-based rules, rate limiting, concurrency locks and validation for Route Handlers and Server Actions | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/route-guard)](https://www.npmjs.com/package/@nx-safe-suite/route-guard) |

### Reliability

The same answers, less load, and work that is not lost.

| Package                                                  | What it does                                                                                                                           | npm                                                                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [`@nx-safe-suite/api-response`](./packages/api-response) | Consistent success and RFC 9457 error responses, business errors, Zod validation errors, offset and cursor pagination, correlation IDs | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/api-response)](https://www.npmjs.com/package/@nx-safe-suite/api-response) |
| [`@nx-safe-suite/server-cache`](./packages/server-cache) | Memory and Redis cache with tenants, tags, stampede protection, Redis failure handling and metrics                                     | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/server-cache)](https://www.npmjs.com/package/@nx-safe-suite/server-cache) |
| [`@nx-safe-suite/jobs`](./packages/jobs)                 | Background jobs on Postgres or Redis, with retries, exponential backoff, a dead-letter queue and idempotency                           | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/jobs)](https://www.npmjs.com/package/@nx-safe-suite/jobs)                 |
| [`@nx-safe-suite/webhooks`](./packages/webhooks)         | Receive and send webhooks with HMAC signatures, typed events, replay protection, idempotency and retries                               | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/webhooks)](https://www.npmjs.com/package/@nx-safe-suite/webhooks)         |

### Observability

What happened, and who did it.

| Package                                                    | What it does                                                                                                        | npm                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`@nx-safe-suite/observability`](./packages/observability) | Structured logs, OpenTelemetry traces and metrics, correlation IDs and Sentry reporting, all linked by the same IDs | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/observability)](https://www.npmjs.com/package/@nx-safe-suite/observability) |
| [`@nx-safe-suite/audit-log`](./packages/audit-log)         | Structured audit trail with automatic masking, change history, background writes, retention and tamper detection    | [![npm](https://img.shields.io/npm/v/@nx-safe-suite/audit-log)](https://www.npmjs.com/package/@nx-safe-suite/audit-log)         |

Install only what you need: no package depends on another. Versions are below 1.0, so a minor version can contain breaking changes. Each package lists them in its `CHANGELOG.md`.

## Installation

```bash
pnpm add @nx-safe-suite/env @nx-safe-suite/api-response @nx-safe-suite/route-guard \
  @nx-safe-suite/server-cache @nx-safe-suite/audit-log \
  @nx-safe-suite/observability @nx-safe-suite/jobs @nx-safe-suite/webhooks \
  @nx-safe-suite/auth @opentelemetry/api zod
```

`zod` 3 or 4 is required by `env` and `route-guard`. `auth` and `route-guard` also need `jose` if they verify JWTs, and `observability` needs `@opentelemetry/api`.

## Compatibility

CI tests these versions on every change, with the packages as they are published:

|            | Tested versions                                                             |
| ---------- | --------------------------------------------------------------------------- |
| Node.js    | 20, 22 and 24                                                               |
| Next.js    | 14 with React 18, 15 and 16 with React 19, in an app that uses all packages |
| Zod        | 3 and 4                                                                     |
| TypeScript | 5.0 and the latest 5.x                                                      |
| Redis      | 5 and 8, and Valkey 8, with `ioredis` and `redis`                           |
| Postgres   | 12, 16 and 18, with `pg`                                                    |

**App Router only.** The packages are made for Route Handlers, Server Actions and Server Components. The Pages Router is neither supported nor tested.

**Edge runtime.** The same app uses all nine packages in Edge routes too, with their memory stores. Three things need Node.js:

- clients that open TCP connections, such as `pg`, `ioredis` and `redis`. On Edge, use the Redis stores with `@upstash/redis`, which works over HTTP;
- `publicFetch`, from `@nx-safe-suite/webhooks/node`;
- `jobs.work()`, which needs a server that stays up. Elsewhere, call `jobs.drain()` from a cron job.

## Using them together

Configure each package once:

```ts
// lib/server.ts
import { cache as reactCache } from "react";
import { headers } from "next/headers";
import { z } from "zod";
import { createAuth } from "@nx-safe-suite/auth";
import { jwt } from "@nx-safe-suite/auth/jwt";
import { createEnv } from "@nx-safe-suite/env";
import { createGuard } from "@nx-safe-suite/route-guard";
import { createCache, MemoryStore } from "@nx-safe-suite/server-cache";
import {
  auditContextFromHeaders,
  ConsoleTransport,
  createAuditLog,
} from "@nx-safe-suite/audit-log";
import { createObservability } from "@nx-safe-suite/observability";

export const env = createEnv({
  server: { JWT_SECRET: z.string().min(32) },
  runtimeEnv: process.env,
});

// Or Better Auth, Auth.js, Clerk, Supabase...
export const { getUser, getActor } = createAuth({
  provider: jwt({
    issuer: "https://auth.example.com/",
    audience: "blog",
    secret: env.JWT_SECRET,
  }),
  headers,
  cache: reactCache,
});

export const obs = createObservability({ serviceName: "blog", headers });

export const guard = createGuard({
  getUserFromRequest: getUser,
  actionHeaders: headers,
  rolePermissions: { admin: ["*:*"], editor: ["posts:*"] },
  rateLimit: { max: 100, window: "1m" },
});

export const cache = createCache({ layers: [new MemoryStore()], defaultTtl: 300 });

export const audit = createAuditLog({
  serviceName: "blog",
  transports: [new ConsoleTransport()],
  context: async () => ({
    ...auditContextFromHeaders(await headers()),
    ...obs.ids(),
    actor: await getActor(),
  }),
});
```

Then a Route Handler only contains what is specific to it:

```ts
// app/api/posts/[id]/route.ts
import { z } from "zod";
import { forRequest, withErrorHandling } from "@nx-safe-suite/api-response";
import { audit, cache, guard, obs } from "@/lib/server";

const params = z.object({ id: z.string() });

const getPost = cache((id: string) => db.post.findUnique({ where: { id } }), {
  namespace: "posts",
  tags: (id) => [`post:${id}`],
});

const onError = (error: unknown) => obs.captureException(error);

export const GET = obs.withRoute(
  "/api/posts/[id]",
  withErrorHandling(
    guard.withGuard({ permissions: ["posts:read"], params }, async (req, { params }) => {
      const api = forRequest(req);
      const post = await obs.span("post.load", () => getPost(params.id));
      return post ? api.ok(post) : api.notFound({ code: "POST_NOT_FOUND" });
    }),
    { onError },
  ),
);

export const PATCH = obs.withRoute(
  "/api/posts/[id]",
  withErrorHandling(
    guard.withGuard(
      { permissions: ["posts:write"], params, body: z.object({ title: z.string().min(1) }) },
      async (req, { params, body }) => {
        const api = forRequest(req);
        const before = await db.post.findUnique({ where: { id: params.id } });
        if (!before) return api.notFound({ code: "POST_NOT_FOUND" });

        const after = await db.post.update({ where: { id: params.id }, data: body });
        await cache.invalidateTag(`post:${params.id}`);
        await audit.log({
          action: "post.update",
          resource: { type: "post", id: params.id },
          changes: { before, after },
        });
        return api.ok(after);
      },
    ),
    { onError },
  ),
);
```

Work that can wait, such as emails, goes to a background job that is retried if it fails:

```ts
// lib/jobs.ts
import { z } from "zod";
import { createJobs, defineJob, PostgresJobStore } from "@nx-safe-suite/jobs";

export const notifyFollowers = defineJob({
  name: "post.notify",
  schema: z.object({ postId: z.string() }),
  handler: async ({ postId }) => sendPostEmails(postId),
});

export const jobs = createJobs({
  store: new PostgresJobStore({ client: pool }),
  jobs: [notifyFollowers],
});

// In a route
await jobs.enqueue(notifyFollowers, { postId }, { idempotencyKey: postId });
```

The [`jobs`](./packages/jobs#running-jobs) README explains how to run them on serverless platforms and on servers.

This setup keeps the cache and the rate limits in memory, which suits a single server. With several, use the Redis stores described in the [`route-guard`](./packages/route-guard#distributed-rate-limiting) and [`server-cache`](./packages/server-cache#several-servers) READMEs.

## Repository structure

This is a monorepo managed with [pnpm workspaces](https://pnpm.io/workspaces) and [Turborepo](https://turbo.build/repo).

```
nx-safe-suite/
├── packages/
│   ├── env/
│   ├── api-response/
│   ├── route-guard/
│   ├── server-cache/
│   ├── audit-log/
│   ├── observability/
│   ├── jobs/
│   ├── webhooks/
│   └── auth/
├── docs/          # Documentation site (static HTML)
├── apps/example/  # Example app, tested with Playwright
├── scripts/       # Checks run in CI on versions and packed packages
├── tests/         # App used to test versions of Next.js, React and Zod
└── .changeset/    # Versioning via Changesets
```

## Development

Requires Node.js 20 or later and pnpm 9.

```bash
pnpm install     # install all workspace dependencies
pnpm build       # build all packages
pnpm test        # run all test suites
pnpm typecheck   # typecheck all packages
pnpm lint        # run ESLint
pnpm format      # format with Prettier

pnpm check:packages   # after a build: pack, install and use every package
pnpm test:servers     # test the stores on REDIS_URL and DATABASE_URL
node scripts/check-next.mjs --next 16   # after a build: use the packages in an app

pnpm check:cycles     # look for circular imports
pnpm check:versions   # compare the versions with the ones on npm
```

To work on a single package:

```bash
pnpm --filter @nx-safe-suite/env dev    # rebuild on change
pnpm --filter @nx-safe-suite/env test
```

## Contributing

Contributions are welcome. Please open an issue before starting work on a larger feature. Every pull request that changes the public behaviour of a package should include tests, documentation and a changeset:

```bash
pnpm changeset
```

A new package starts at version `0.0.0` with a changeset.

## Release process

Releases are automated with [Changesets](https://github.com/changesets/changesets) and GitHub Actions:

1. Merge pull requests with changesets into `main`.
2. The Release workflow opens or updates a "chore: version packages" pull request with all pending changesets.
3. Merging it publishes the updated packages to npm with provenance, and attaches an SBOM to each GitHub release.

## Security

Report vulnerabilities privately, as described in the [security policy](./SECURITY.md). It also explains how to check where the packages come from and what they install.

## License

MIT © [Albert Deutou Ngodji](https://github.com/adeutou)

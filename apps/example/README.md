# Example app

A small project manager shared by several organizations. It uses the nine packages together, in the way a real application would.

## Run it

Requires Node.js 22 or later and pnpm 9. Postgres and Redis are optional. From the root of the repository:

```bash
pnpm install
pnpm build          # the packages
cd apps/example
pnpm db:setup       # writes .env, creates the tables and the demonstration accounts
pnpm dev
```

Open <http://localhost:3000> and sign in with the password `demo-password`:

| Account             | Acme   | Globex |
| ------------------- | ------ | ------ |
| `alice@example.com` | owner  | member |
| `bob@example.com`   | member |        |
| `carol@example.com` |        | owner  |

Then try this:

1. As Bob, create a project. The activity line comes from a background job: reload the page to see it.
2. As Alice, open the audit log, then switch to Globex. She is only a member there, so the audit log disappears.
3. Create more than 3 projects in Acme. The free plan refuses the fourth.
4. Run `pnpm billing acme pro` in another terminal. It sends a signed webhook, as a billing provider would, and the limit becomes 100.

Without `DATABASE_URL`, the data is in an embedded Postgres ([PGlite](https://pglite.dev)), in `.data/`. Delete this folder to start again. Set `DATABASE_URL` and `REDIS_URL` in `.env` to use real servers, then run `pnpm db:setup` again.

## Where to look

| To see                                                        | Package         | File                                                                                            |
| ------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------- |
| Settings checked at startup                                   | `env`           | [`lib/env.ts`](./lib/env.ts)                                                                    |
| The user, with the role in the active organization            | `auth`          | [`lib/session.ts`](./lib/session.ts)                                                            |
| Roles, permissions and rate limits                            | `route-guard`   | [`lib/permissions.ts`](./lib/permissions.ts), [`lib/guard.ts`](./lib/guard.ts)                  |
| Protected Route Handlers                                      | `route-guard`   | [`app/api/projects/`](./app/api/projects)                                                       |
| Protected Server Actions, with errors in the form             | `route-guard`   | [`app/actions.ts`](./app/actions.ts)                                                            |
| Errors with the same code in the API and in the forms         | `api-response`  | [`lib/errors.ts`](./lib/errors.ts)                                                              |
| A cache separate for each organization                        | `server-cache`  | [`lib/cache.ts`](./lib/cache.ts), [`lib/projects.ts`](./lib/projects.ts)                        |
| Who changed what                                              | `audit-log`     | [`lib/audit.ts`](./lib/audit.ts)                                                                |
| A job added in the same transaction as the data               | `jobs`          | [`lib/projects.ts`](./lib/projects.ts), [`lib/jobs.ts`](./lib/jobs.ts)                          |
| A signed webhook, handled once                                | `webhooks`      | [`app/api/webhooks/billing/`](./app/api/webhooks/billing), [`lib/billing.ts`](./lib/billing.ts) |
| Logs that share a correlation ID, from the request to the job | `observability` | [`lib/obs.ts`](./lib/obs.ts), [`lib/jobs.ts`](./lib/jobs.ts)                                    |

Every query on projects is limited to the organization of the user, in [`lib/projects.ts`](./lib/projects.ts). Asking for a project of another organization gives "not found".

## Before you reuse it

- Remove `seed()` from [`scripts/setup.ts`](./scripts/setup.ts): the password of the demonstration accounts is public.
- Use `DATABASE_URL`. The embedded database only works with one process.
- Set `REDIS_URL` if you have several servers. Otherwise, each one has its own cache and rate limits.
- Call `/api/jobs` every minute with the header `Authorization: Bearer <CRON_SECRET>`, for the jobs to be retried.
- Rate limits expect one proxy in front of the application: see [`lib/guard.ts`](./lib/guard.ts).
- There are no pages to sign up, change a password or invite members. [Better Auth](https://www.better-auth.com) provides what they need.

## Tests

The [end-to-end tests](./e2e/app.spec.ts) use a browser and an empty database:

```bash
pnpm exec playwright install chromium
pnpm build
pnpm e2e
```

CI runs them with the embedded database, and with Postgres and Redis.

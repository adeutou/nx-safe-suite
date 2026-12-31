# @nx-safe-suite/audit-log

> Structured, GDPR-friendly audit logging for Next.js with pluggable transports.

[![npm version](https://img.shields.io/npm/v/@nx-safe-suite/audit-log)](https://www.npmjs.com/package/@nx-safe-suite/audit-log)
[![license](https://img.shields.io/npm/l/@nx-safe-suite/audit-log)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Quick start](#quick-start)
- [Correlation and trace IDs](#correlation-and-trace-ids)
- [Actor identity](#actor-identity)
- [Change history](#change-history)
- [Masking](#masking)
- [Transports](#transports)
- [Asynchronous writes](#asynchronous-writes)
- [Retention](#retention)
- [Tamper protection](#tamper-protection)
- [Failures](#failures)

## Installation

```bash
pnpm add @nx-safe-suite/audit-log
```

No runtime dependency. Requires the Web Crypto API (Node.js 20+, Edge runtime).

## Quick start

```ts
// lib/audit.ts
import { ConsoleTransport, createAuditLog, PrismaTransport } from "@nx-safe-suite/audit-log";

export const audit = createAuditLog({
  serviceName: "my-saas",
  transports: [new ConsoleTransport(), new PrismaTransport({ model: db.auditLog })],
  sensitiveFields: ["email", "phone"],
});
```

```ts
await audit.log({
  action: "user.delete",
  actor: { id: session.user.id },
  resource: { type: "user", id: targetUserId },
  payload: { reason: "GDPR request" },
});
```

Every entry also receives an `id`, a `timestamp` and a `status` (`"success"` by default).

## Correlation and trace IDs

| Field              | Links                                                               |
| ------------------ | ------------------------------------------------------------------- |
| `correlationId`    | Every event of one business operation, across requests and services |
| `traceId`/`spanId` | The event to its distributed trace (W3C Trace Context)              |

Resolve them once with `context` instead of repeating them in each call:

```ts
import { auditContextFromHeaders, createAuditLog } from "@nx-safe-suite/audit-log";
import { headers } from "next/headers";

export const audit = createAuditLog({
  transports,
  context: async () => {
    const context = auditContextFromHeaders(await headers(), { trustedProxies: 1 });
    const session = await auth();
    return { ...context, actor: { ...context.actor, id: session?.user.id } };
  },
});
```

`auditContextFromHeaders` reads `x-correlation-id` or `x-request-id`, `traceparent` and the user agent. Clients can send any value in these headers: malformed IDs are ignored, but do not treat a correlation ID as proof of anything. If nothing upstream sets one, do it in your middleware:

```ts
const requestHeaders = new Headers(request.headers);
requestHeaders.set("x-correlation-id", crypto.randomUUID());
return NextResponse.next({ request: { headers: requestHeaders } });
```

The IP is only recorded when `trustedProxies` tells how many of your proxies append to `X-Forwarded-For`, because the rest of that header can be forged.

With OpenTelemetry, return the active span's IDs from `context` instead:

```ts
const span = trace.getActiveSpan()?.spanContext();
return { traceId: span?.traceId, spanId: span?.spanId };
```

Outside of a request, preset the context with a child logger. It shares its parent's transports and settings, `context` resolver included:

```ts
const jobAudit = audit.child({ correlationId: job.id, actor: { type: "system", name: "billing" } });
```

`log()` values take precedence over `child()` values, which take precedence over `context`. If `context` throws, as `headers()` does outside of a request, the error is reported and the entry is recorded without it.

## Actor identity

```ts
actor: {
  id: "u_42",
  type: "user", // "user" | "service" | "system" | "anonymous"
  role: "admin",
  tenantId: "acme",
  impersonatedBy: { id: "support_7" },
}
```

An actor given to `log()` is completed with the one from `context` when it is the same person. When it is someone else, only the IP and user agent carry over.

Set `requireActor: true` to refuse entries that identify nobody. An actor needs an `id`, or the type `"system"` or `"anonymous"`.

## Change history

```ts
const before = await db.user.findUniqueOrThrow({ where: { id } });
const after = await db.user.update({ where: { id }, data });

await audit.log({
  action: "user.update",
  resource: { type: "user", id },
  changes: { before, after },
});
// changes: [
//   { path: "role", op: "changed", before: "user", after: "admin" },
//   { path: "password", op: "changed", before: "[REDACTED]", after: "[REDACTED]" },
// ]
```

Only the fields that differ are recorded, and masked fields still show that they changed. Omit `before` for a creation and `after` for a deletion. Nested objects are compared field by field, arrays as a whole. `diffChanges(before, after)` is available separately; its result is not masked.

## Masking

Values are replaced with `"[REDACTED]"` before any transport sees them.

- **Automatically, by name:** `password`, `accessToken`, `apiKey`, `clientSecret`, `authorization`, `cookie`, `sessionId`, `cardNumber`, `cvv`, `ssn`, `iban` and similar names. Booleans such as `hasPassword` are kept.
- **Automatically, by format:** JWTs, bearer tokens, private keys, common provider API keys, payment card numbers and URL credentials, inside any string.
- **Your own fields:** `sensitiveFields`. Personal data such as names and emails is not masked by default, since it is often what an audit log is for.

Names are compared without case or separators: `creditCard` matches `credit_card`. Masking covers `actor`, `payload`, `changes` and extra fields. In `resource`, `type`, `id` and `label` are only checked by format.

```ts
createAuditLog({
  transports,
  sensitiveFields: ["email"],
  masking: {
    allowFields: ["pin"], // not a secret in this application
    // defaults: false,     // turn off detection by name
    // detectValues: false, // turn off detection by format
  },
});
```

Detection is a safety net and cannot recognise every secret, for example a password in the middle of a sentence. Avoid logging secrets in the first place.

## Transports

| Transport          | Destination                                                                |
| ------------------ | -------------------------------------------------------------------------- |
| `ConsoleTransport` | JSON lines on stdout or stderr                                             |
| `HttpTransport`    | POST to a webhook; retries network errors, timeouts, 408, 425, 429 and 5xx |
| `PrismaTransport`  | A Prisma model, with `mapEntry` if its columns differ                      |
| `QueueTransport`   | Wraps another transport to [write in the background](#asynchronous-writes) |

A custom transport implements `send(entry)`, and optionally `sendBatch`, `flush`, `close` and `purgeExpired`. Entries are frozen: copy them if you need another shape.

<details>
<summary>Prisma model covering every feature</summary>

```prisma
model AuditLog {
  id            String    @id
  timestamp     DateTime
  action        String
  status        String
  service       String?
  correlationId String?
  traceId       String?
  spanId        String?
  actor         Json?
  resource      Json?
  payload       Json?
  changes       Json?
  expiresAt     DateTime?
  integrity     Json?

  @@index([timestamp])
  @@index([correlationId])
  @@index([expiresAt])
}
```

`id` is only written with `includeId: true` or when entries are signed, so tables that generate their own ID keep working. `correlationId`, `spanId`, `changes`, `expiresAt` and `integrity` are only written when you use them. MySQL users should add `@db.Text` to `String` columns that may exceed 191 characters.

</details>

## Asynchronous writes

By default `log()` resolves once every transport has stored the entry. Wrap a transport in a `QueueTransport` to respond without waiting for it:

```ts
import { after } from "next/server";

new QueueTransport({
  transport: new PrismaTransport({ model: db.auditLog, batch: true }),
  waitUntil: after,
  onError: (error, entries) => saveElsewhere(entries),
});
```

| Option            | Default | Description                                                        |
| ----------------- | ------- | ------------------------------------------------------------------ |
| `batchSize`       | `50`    | Entries written per batch                                          |
| `flushIntervalMs` | `1000`  | Longest wait before a write                                        |
| `maxQueueSize`    | `10000` | Beyond that, `log()` fails instead of losing the entry unnoticed   |
| `maxAttempts`     | `3`     | Attempts per entry                                                 |
| `retryDelayMs`    | `500`   | Delay before the first retry, then doubled                         |
| `waitUntil`       | none    | Keeps a serverless function alive; entries are written immediately |
| `onError`         | console | Receives the entries given up on                                   |

`batch: true` makes `PrismaTransport` use `createMany`, and `HttpTransport` send a JSON array. `HttpTransport` already retries by itself: set `maxAttempts: 1` on it to let only the queue retry.

**The queue lives in memory.** Entries not yet written are lost if the process is killed. On a long-running server, write what is left on shutdown:

```ts
process.on("SIGTERM", () => audit.close());
```

For events that must be stored before the action is confirmed, use the bare transport and await `log()`. Delivery is at least once: use the entry `id` to ignore duplicates.

## Retention

```ts
createAuditLog({
  transports,
  retention: {
    days: 365,
    rules: [
      { action: "auth.*", days: 90 },
      { action: "invoice.*", days: null }, // kept forever
    ],
  },
});
```

The first matching rule wins. Each entry gets an `expiresAt` date, computed from its `timestamp`. Nothing is deleted until you ask for it, for example from a daily cron job:

```ts
const deleted = await audit.purgeExpired();
```

`PrismaTransport` supports purging; for other destinations, use `expiresAt` or their own retention settings. Changing the settings does not affect entries already recorded.

## Tamper protection

Entries are copied when `log()` is called, then frozen: neither your code nor a transport can alter them afterwards. To detect changes made later in the database, sign them:

```ts
createAuditLog({
  transports,
  integrity: { secret: env.AUDIT_SECRET, keyId: "2026-07" }, // openssl rand -base64 32
});
```

Each entry then carries an HMAC-SHA256 signature that includes the previous entry's. Check them with:

```ts
import { verifyAuditTrail } from "@nx-safe-suite/audit-log";

const report = await verifyAuditTrail(await db.auditLog.findMany(), { secret: env.AUDIT_SECRET });
report.valid; // boolean
report.issues; // [{ type: "modified", entryId, chainId, seq }]
```

| Issue         | Meaning                                        |
| ------------- | ---------------------------------------------- |
| `modified`    | The content does not match the signature       |
| `missing`     | Entries are absent just before this one        |
| `duplicate`   | The same position appears twice                |
| `broken-link` | The entry does not follow the previous one     |
| `unsigned`    | The signature is absent or malformed           |
| `unknown-key` | No secret was provided for the entry's `keyId` |

What to know before relying on it:

- **It reveals tampering, it does not prevent it.** Give the application a database role that can only insert and read (`REVOKE UPDATE, DELETE ON "AuditLog" FROM app`), and purge with another role.
- **Some removals leave no trace** in the remaining entries: the latest ones of a chain, or a whole chain. The start of a chain missing (`firstSeq > 1`) looks the same as a purge. Send entries to a second destination, or regularly save `report.chains` elsewhere, and compare.
- **Whoever has the secret can forge entries.** Do not store it in the same database.
- **Each logger instance starts its own chains**, one per retention period, so several servers can write without coordination. Create the logger once per process. On serverless platforms chains are short, which makes the second destination more important.
- **A `missing` issue can also be a write that failed.** Compare it with your `onError` reports.
- **Verify whole chains**, in the shape the transport received. With a custom `mapEntry` or additional columns, map the rows back first.

To rotate the key, change `secret` and `keyId`, then verify with every key: `secret: { "2026-07": oldSecret, "2027-01": newSecret }`.

## Failures

By default `log()` rejects if a transport fails, after having tried all of them. With `silent: true` it never rejects, and failures go to `onError`, or to `console.error` if you do not provide it:

```ts
createAuditLog({
  transports,
  silent: true,
  onError: (error, { entry, transport }) => Sentry.captureException(error),
});
```

## License

MIT

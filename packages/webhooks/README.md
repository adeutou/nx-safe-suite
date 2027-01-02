# @nx-safe-suite/webhooks

> Receive and send webhooks in Next.js: HMAC signatures, typed events, replay protection, idempotency and retries.

[![npm](https://img.shields.io/npm/v/@nx-safe-suite/webhooks)](https://www.npmjs.com/package/@nx-safe-suite/webhooks)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Install](#install)
- [Receive webhooks](#receive-webhooks)
- [Senders](#senders)
- [Replays and repeated events](#replays-and-repeated-events)
- [Failures and retries](#failures-and-retries)
- [Send webhooks](#send-webhooks)
- [Stores](#stores)
- [Monitoring](#monitoring)
- [Testing](#testing)
- [Options](#options)

## Install

```bash
pnpm add @nx-safe-suite/webhooks
```

No dependencies. Works in the Node.js and Edge runtimes, with `zod` 3 or 4 if you want to validate payloads.

## Receive webhooks

```ts
// app/api/webhooks/stripe/route.ts
import { Pool } from "pg";
import { z } from "zod";
import { createWebhook, on, PostgresWebhookStore, stripe } from "@nx-safe-suite/webhooks";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const InvoicePaid = z.object({
  data: z.object({ object: z.object({ id: z.string(), amount_paid: z.number() }) }),
});

export const POST = createWebhook({
  name: "stripe",
  verifier: stripe({ secret: process.env.STRIPE_WEBHOOK_SECRET }),
  store: new PostgresWebhookStore({ client: pool }),
  events: [
    on("invoice.paid", InvoicePaid, async ({ payload }) => {
      await markAsPaid(payload.data.object.id);
    }),
  ],
});
```

Then [create the table](#postgres).

For each request, `createWebhook`:

1. checks the signature on the exact bytes received, then the age of the request;
2. answers 200 without doing anything if the event was already handled;
3. validates the payload with your schema, and gives it to the handler with its type.

The payload is the whole body. Event types that have no handler are accepted and ignored. To handle them all, use `on("*", handler)`.

## Senders

| Verifier   | For                                                                                                                        | Signed time |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `standard` | [Standard Webhooks](https://www.standardwebhooks.com), Svix (Clerk, Resend...) and this package's [sender](#send-webhooks) | yes         |
| `stripe`   | Stripe                                                                                                                     | yes         |
| `github`   | GitHub, with the content type `application/json`                                                                           | no          |
| `shopify`  | Shopify                                                                                                                    | no          |
| `hmac`     | Other senders that sign with an HMAC                                                                                       | optional    |

For example, Slack, which also expects an answer to a challenge:

```ts
import { hmac, on } from "@nx-safe-suite/webhooks";

const verifier = hmac({
  secret: process.env.SLACK_SIGNING_SECRET,
  header: "x-slack-signature",
  prefix: "v0=",
  timestampHeader: "x-slack-request-timestamp",
  message: ({ timestamp, body }) => `v0:${timestamp}:${body}`,
});

const challenge = on("url_verification", z.object({ challenge: z.string() }), ({ payload }) =>
  Response.json({ challenge: payload.challenge }),
);
```

For a signature that is not an HMAC, implement the `WebhookVerifier` interface.

**Changing a secret**: every verifier accepts several secrets, e.g. `secret: [process.env.NEW_SECRET, process.env.OLD_SECRET]`. If none is set, every request is refused with status 500.

## Replays and repeated events

A valid request can arrive twice: senders repeat events, and someone who obtained a copy of a request can send it again. Two protections apply:

- **Time**: requests signed more than 5 minutes ago (`tolerance`) are refused, if the sender signs the time.
- **Memory**: the store remembers handled events for 7 days (`retention`).

GitHub and Shopify do not sign the time. Only the store protects you there, so a copy is accepted again once `retention` is over. Choose a longer one if this matters. They do not sign the ID or the type of the event either, so events are recognised by their body, not by an ID that could be changed.

Events are handled once, except in one case: if the process is killed after the handler did its work but before this was recorded, the event is handled again when the sender repeats it. To cover it, make the handler safe to repeat, with `event.key` as idempotency key:

```ts
on("invoice.paid", InvoicePaid, async ({ key, payload }) => {
  await jobs.enqueue(sendReceipt, { id: payload.data.object.id }, { idempotencyKey: key });
});
```

## Failures and retries

When a handler throws, the event is released and the answer is a 500, so that the sender tries again.

| Status | When                                                      |
| ------ | --------------------------------------------------------- |
| 200    | Handled, already handled, or no handler for this type     |
| 400    | The body is signed but not usable                         |
| 401    | Signature missing, wrong or too old                       |
| 409    | The same event is being handled by another request        |
| 413    | The body is larger than `maxBodyBytes`                    |
| 422    | The schema refuses the payload                            |
| 500    | The handler failed, or the webhook is not well configured |
| 503    | The store is not available                                |

Senders only wait a few seconds for an answer, and **some never try again, such as GitHub**. For anything slow or important, only add a background job in the handler, as above with [`@nx-safe-suite/jobs`](../jobs), which has its own retries.

## Send webhooks

```ts
import { createWebhookSender, generateSecret } from "@nx-safe-suite/webhooks";

// Once per customer. Show it to them, and store it encrypted.
const secret = generateSecret();

const webhooks = createWebhookSender();
await webhooks.send({
  url: "https://customer.example.com/webhooks",
  secret,
  type: "order.paid",
  data: { orderId: "123" },
});
```

Requests follow the Standard Webhooks format. Your customers can verify them with this package or with [libraries for most languages](https://github.com/standard-webhooks/standard-webhooks).

`send` tries 3 times: after a network error, a timeout, a 5xx status, or a 408, 409, 425 or 429. It then throws a `WebhookDeliveryError`.

### Retry for hours

Customers' servers can be down for a while. Send from a [background job](../jobs), with one attempt at a time:

```ts
import { defineJob, PermanentError, RetryLaterError } from "@nx-safe-suite/jobs";
import { createWebhookSender, WebhookDeliveryError } from "@nx-safe-suite/webhooks";

const webhooks = createWebhookSender({ maxAttempts: 1 });

export const deliverWebhook = defineJob<{ endpointId: string; type: string; data: unknown }>({
  name: "webhook.deliver",
  maxAttempts: 10,
  backoff: { initial: "30s", factor: 3, max: "12h" },
  handler: async ({ endpointId, type, data }, ctx) => {
    const { url, secret } = await getEndpoint(endpointId);
    try {
      // The same ID at each attempt: the customer can ignore repetitions.
      await webhooks.send({ url, secret, type, data, id: ctx.id, signal: ctx.signal });
    } catch (error) {
      if (!(error instanceof WebhookDeliveryError)) throw error;
      if (!error.retryable) throw new PermanentError(error.message);
      if (error.retryAfterMs) throw new RetryLaterError(error.message, error.retryAfterMs);
      throw error;
    }
  },
});
```

### URLs given by customers

A customer could enter an address of your own network, such as `http://169.254.169.254`, to make your server call it. By default, `send` only accepts `https:`, refuses private addresses and names such as `localhost`, and does not follow redirections.

A public name can still lead to a private address. On Node.js, `publicFetch` checks the addresses behind the name, then connects to these same addresses, so that a hostile DNS server cannot change its answer in between:

```ts
import { createWebhookSender } from "@nx-safe-suite/webhooks";
import { publicFetch } from "@nx-safe-suite/webhooks/node";

const webhooks = createWebhookSender({ fetch: publicFetch });
```

It connects directly, without the proxy of `HTTP_PROXY` or `HTTPS_PROXY`. Elsewhere, such as on the Edge runtime, the address cannot be checked: send these webhooks from Node.js.

To refuse other URLs, e.g. those of your own domain, throw an error in `checkUrl`, which is called before each attempt.

In development, `allowPrivateUrls: true` accepts `http://localhost`.

## Stores

### Postgres

Requires Postgres 12 or later. Add the table to your migrations with the SQL returned by `postgresSchema()`, or call `await store.migrate()` from a deployment script. Old rows are deleted automatically.

A `Pool` from `pg` can be used directly. For Prisma:

```ts
import { fromPrisma, PostgresWebhookStore } from "@nx-safe-suite/webhooks";

const store = new PostgresWebhookStore({ client: fromPrisma(prisma), table: "nss_webhooks" });
```

For any other client, pass an object with a `query(text, params)` method that returns `{ rows }`.

### Redis

```ts
import { Redis } from "ioredis";
import { fromIoredis, RedisWebhookStore } from "@nx-safe-suite/webhooks";

const store = new RedisWebhookStore({ client: fromIoredis(new Redis(process.env.REDIS_URL!)) });
```

Use `fromNodeRedis` for `redis`. Clients from `@upstash/redis` need no adapter. If Redis is allowed to evict keys, forgotten events can be handled again: set `maxmemory-policy` to `noeviction`.

### Memory

`new MemoryWebhookStore()` is for development and tests only. On serverless platforms, each instance has its own memory, so replays would get through.

## Monitoring

By default, failures and refused requests are printed to the console. Use `onEvent` to send them elsewhere:

```ts
createWebhook({
  name: "stripe",
  verifier,
  store,
  events,
  onEvent: (log) => {
    if (log.type === "rejected") metrics.increment("webhook.rejected", { reason: log.reason });
    if (log.type === "failed") alertTeam(log.event.type, log.error);
  },
});
```

Types: `processed`, `duplicate`, `busy`, `ignored`, `rejected`, `invalid` and `failed`. They never contain the payload or the signature.

With [`@nx-safe-suite/observability`](../observability), add `wrap: (event, run) => obs.operation(event.type, run)` to get logs, traces and metrics.

## Testing

`signWebhook` makes the headers of a valid request:

```ts
const body = JSON.stringify({ type: "order.paid", data: { orderId: "1" } });
const headers = await signWebhook({ secret, id: "msg_1", body });

const response = await POST(new Request("http://test", { method: "POST", headers, body }));
expect(response.status).toBe(200);
```

## Options

`createWebhook`:

| Option         | Default         | Description                                                                       |
| -------------- | --------------- | --------------------------------------------------------------------------------- |
| `name`         | required        | Unique among your webhooks. Do not change it later                                |
| `verifier`     | required        | See [Senders](#senders)                                                           |
| `store`        | required        | See [Stores](#stores)                                                             |
| `events`       | required        | Handlers made with `on(type, schema?, handler)`                                   |
| `retention`    | `"7d"`          | How long handled events are remembered                                            |
| `lease`        | `"5m"`          | Must be longer than any handler. An event of a lost process is blocked until then |
| `maxBodyBytes` | 5 MB            | Larger bodies are refused                                                         |
| `wrap`         | none            | Runs around each handler                                                          |
| `onEvent`      | console         | See [Monitoring](#monitoring)                                                     |
| `onError`      | `console.error` | Problems with the settings, the store or the callbacks                            |

`createWebhookSender`:

| Option             | Default | Description                                   |
| ------------------ | ------- | --------------------------------------------- |
| `maxAttempts`      | `3`     | Including the first                           |
| `backoff.initial`  | `"1s"`  | Wait after the first failure, then doubled    |
| `backoff.max`      | `"30s"` | Longest wait. Longer `Retry-After` are thrown |
| `timeout`          | `"10s"` | Longest duration of one attempt               |
| `allowPrivateUrls` | `false` | Accepts `http:` and private addresses         |
| `checkUrl`         | none    | Throws to refuse a URL                        |
| `fetch`            | global  | Use `publicFetch` for URLs of customers       |

Durations are milliseconds or strings such as `"30s"`, `"5m"`, `"2h"` and `"7d"`.

## License

MIT

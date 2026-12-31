# @nx-safe-suite/observability

> Structured logs, OpenTelemetry traces and metrics, correlation IDs and Sentry reporting for Next.js, all linked by the same IDs.

[![npm](https://img.shields.io/npm/v/@nx-safe-suite/observability)](https://www.npmjs.com/package/@nx-safe-suite/observability)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

- [Install](#install)
- [Quick start](#quick-start)
- [Logs](#logs)
- [Redaction](#redaction)
- [Correlation IDs](#correlation-ids)
- [Traces](#traces)
- [Metrics](#metrics)
- [Sentry](#sentry)
- [Setting up OpenTelemetry](#setting-up-opentelemetry)
- [Server Actions and jobs](#server-actions-and-jobs)
- [With the other packages](#with-the-other-packages)
- [Options](#options)

## Install

```bash
pnpm add @nx-safe-suite/observability @opentelemetry/api
```

`@opentelemetry/api` is the only peer dependency. Without an OpenTelemetry SDK, spans and metrics do nothing and logs still work, so you can start with logs and add the rest later. The package runs on Node.js and on the Edge runtime.

## Quick start

```ts
// lib/obs.ts
import { headers } from "next/headers";
import { after } from "next/server";
import { createObservability } from "@nx-safe-suite/observability";

export const obs = createObservability({
  serviceName: "shop",
  version: process.env.VERCEL_GIT_COMMIT_SHA,
  headers, // lets Server Actions read the correlation ID
  waitUntil: after, // lets error reports finish on serverless
});
```

```ts
// app/api/orders/[id]/route.ts
import { obs } from "@/lib/obs";

export const GET = obs.withRoute(
  "/api/orders/[id]",
  async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    obs.logger.info("loading order", { orderId: id });

    const order = await obs.span("db.order.find", () => db.order.findUnique({ where: { id } }));
    return Response.json(order);
  },
);
```

`withRoute` gives the request a correlation ID, a span, a duration metric and one log line when it ends:

```json
{"time":"2026-12-31T10:14:28.094Z","level":"info","message":"loading order","service":"shop","environment":"production","correlationId":"8f14e45f-ceea-467f-a8f5-1c4d3b2a9e01","traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"12f52d2afbafb427","orderId":"7"}
{"time":"2026-12-31T10:14:28.099Z","level":"info","message":"request completed","service":"shop","environment":"production","correlationId":"8f14e45f-ceea-467f-a8f5-1c4d3b2a9e01","traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"12f52d2afbafb427","method":"GET","route":"/api/orders/[id]","status":200,"durationMs":9}
```

If the handler throws, the error is logged, reported and passed on to Next.js. `redirect()` and `notFound()` are not treated as errors.

> Pass the route **pattern** (`/api/orders/[id]`), not the actual path: each distinct value creates a new metric series.

To also report errors thrown while rendering pages, export `onRequestError`:

```ts
// instrumentation.ts
import { obs } from "./lib/obs";

export const onRequestError = obs.onRequestError;
```

An error that goes through several of these layers is reported only once.

## Logs

```ts
obs.logger.info("order placed", { orderId, total });
obs.logger.error("payment failed", { err: error, orderId }); // name, message, stack and cause
obs.logger.warn("retrying", error); // the error alone

const log = obs.logger.child({ module: "billing" });

obs.addContext({ userId: user.id }); // on every following line of this request
```

Levels are `debug`, `info`, `warn`, `error` and `fatal`. The default is `debug` in development, where lines are printed as readable text, and `info` elsewhere, where they are JSON.

A field named like one of the record's own (`level`, `traceId`...) is written with a trailing underscore. Long strings, large lists and deep objects are truncated. Logging never throws.

### Sinks

A sink is a function that receives each finished record:

```ts
import { consoleSink, createObservability, otelLogSink } from "@nx-safe-suite/observability";
import { logs } from "@opentelemetry/api-logs";

createObservability({
  serviceName: "shop",
  sinks: [
    // Rename fields for your platform, here Google Cloud Logging.
    consoleSink({ format: ({ level, ...rest }) => ({ severity: level.toUpperCase(), ...rest }) }),
    // Send logs through the OpenTelemetry Logs SDK.
    otelLogSink(logs.getLogger("shop")),
  ],
});
```

## Redaction

Secrets are replaced with `[REDACTED]` in logs, span attributes and recorded exceptions:

- by field name, at any depth: `password`, `accessToken`, `authorization`, `cookie`, `apiKey`...
- by format, inside any string: JWTs, bearer tokens, private keys, common provider keys, card numbers, passwords in URLs.

```ts
createObservability({
  serviceName: "shop",
  redact: {
    fields: ["email", "phone"], // hide these too
    allowFields: ["pin"], // not a secret here
  },
});
```

Personal data such as emails is **not** hidden unless you list it. Detection by format covers common cases only: do not rely on it to log arbitrary payloads. Metric attributes and `tags` are not redacted.

## Correlation IDs

The ID comes from the `X-Correlation-Id` or `X-Request-Id` request header. If there is none, or if it contains unexpected characters, one is generated. It is added to every log line and to the response.

When the handler throws, including through `redirect()`, Next.js builds the response itself and the header is missing from it. Errors turned into responses by `withErrorHandling` from [`api-response`](../api-response) do carry it.

```ts
obs.ids(); // { correlationId, traceId, spanId }

// Let another of your services continue the trace.
await fetch("https://billing.internal/charge", { headers: obs.propagationHeaders() });
```

Only send these headers to services you trust. The correlation ID is chosen by the client, so never use it to authorise anything.

## Traces

```ts
const pdf = await obs.span("invoice.render", (span) => {
  span.setAttribute("invoice.pages", 3);
  return renderInvoice(order);
});
```

Spans nest automatically, return what the function returns, and record what it throws. Prisma and Drizzle queries can be returned directly: they run inside the span and come back as a regular promise.

If a caller sends a `traceparent` header, its trace is continued. Use sampling in your OpenTelemetry SDK to control volume, and do not trust `traceparent` from the public internet for sampling decisions if cost matters.

## Metrics

```ts
export const ordersCreated = obs.counter("orders.created", { unit: "{order}" });
export const pdfDuration = obs.duration("invoice.render.duration");

ordersCreated.add(1, { plan: "pro" });
await pdfDuration.time(() => renderInvoice(order)); // in seconds
```

`upDownCounter`, `gauge` and `histogram` are available too. Instruments can be created at module level, even before the SDK starts.

Two metrics are recorded for you:

| Metric                         | Recorded by               | Attributes                                                                               |
| ------------------------------ | ------------------------- | ---------------------------------------------------------------------------------------- |
| `http.server.request.duration` | `withRoute`               | `http.request.method`, `http.route`, `http.response.status_code`, `error.type` (failure) |
| `app.operation.duration`       | `withAction`, `operation` | `operation.name`, `error.type` (failure)                                                 |

> Never use IDs, emails or URLs as metric attributes: each combination of values is stored separately, and the cost grows with them.

## Sentry

```ts
import * as Sentry from "@sentry/nextjs";
import { createObservability, sentryReporter } from "@nx-safe-suite/observability";

export const obs = createObservability({
  serviceName: "shop",
  reporters: [sentryReporter(Sentry)],
});
```

Unhandled errors are sent with the tags `correlation_id`, `otel.trace_id` and `otel.span_id`, so you can go from an issue to its logs and trace. Report the ones you handle yourself with:

```ts
obs.captureException(error, {
  message: "payment failed",
  tags: { provider: "stripe" },
  fields: { orderId },
});
```

> Sentry receives the original error: its message is **not** redacted. Use Sentry's `beforeSend` if your error messages can contain secrets.

`onRequestError` replaces `Sentry.captureRequestError`: export only one of them.

A reporter is a function `(error, report) => unknown`, so any other error tracker can be connected the same way.

## Setting up OpenTelemetry

This package creates spans and metrics; an SDK exports them. Choose one of these.

### OpenTelemetry SDK, with or without Sentry

```bash
pnpm add @vercel/otel
```

```ts
// instrumentation.ts
import * as Sentry from "@sentry/nextjs";
import { registerOTel } from "@vercel/otel";
import { obs } from "./lib/obs";

export function register() {
  registerOTel({ serviceName: "shop" });

  // Only if you use Sentry (version 11).
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    enableOpenTelemetrySetup: false, // otherwise Sentry registers its own tracer
    integrations: [Sentry.openTelemetryIntegration()], // errors join the active trace
  });
}

export const onRequestError = obs.onRequestError;
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the address of your collector or vendor. For metrics, pass `metricReaders` to `registerOTel`. On a Node.js server you can use `NodeSDK` from `@opentelemetry/sdk-node` instead.

### Sentry alone

Keep the default `Sentry.init()` with a `tracesSampleRate`. Sentry registers its own tracer and your spans appear there. Metrics still need an OpenTelemetry SDK.

## Server Actions and jobs

```ts
"use server";
import { obs } from "@/lib/obs";

const add = obs.withAction("cart.add", async (productId: string) => {
  obs.logger.info("adding to cart", { productId });
});

export async function addToCart(productId: string) {
  return add(productId);
}
```

Use `operation` for cron jobs, webhooks and queue messages. Store the correlation ID with a job to link it to the request that created it:

```ts
await queue.add("send-invoice", { orderId, correlationId: obs.ids().correlationId });

// In the worker
await obs.operation("invoice.send", () => sendInvoice(job.data.orderId), {
  correlationId: job.data.correlationId,
});
```

Successful operations are logged at the `debug` level, failures at `error`.

## With the other packages

Put `withRoute` outside of `withErrorHandling`, and report the errors that it turns into responses:

```ts
import { withErrorHandling } from "@nx-safe-suite/api-response";

export const GET = obs.withRoute(
  "/api/orders",
  withErrorHandling(handler, { onError: (error) => obs.captureException(error) }),
);
```

Both use the same correlation ID. Give it to [`audit-log`](../audit-log) as well:

```ts
const audit = createAuditLog({ transports, context: () => obs.ids() });
```

These are different tools: logs can be sampled, dropped and kept for days, while an audit trail must be complete. Do not replace one with the other.

## Options

| Option        | Default                                 | Description                                                 |
| ------------- | --------------------------------------- | ----------------------------------------------------------- |
| `serviceName` | required                                | Name of the application                                     |
| `version`     | none                                    | Release, e.g. the commit SHA                                |
| `environment` | `NODE_ENV`                              | Added to every line                                         |
| `level`       | `debug` in development, else `info`     | Lowest level written                                        |
| `sinks`       | console: text in development, else JSON | Where logs go                                               |
| `redact`      | secrets by name and by format           | See [Redaction](#redaction)                                 |
| `reporters`   | none                                    | Where errors go, see [Sentry](#sentry)                      |
| `headers`     | none                                    | `headers` from `next/headers`, for Server Actions           |
| `waitUntil`   | none                                    | `after` from `next/server`, so that reports are not cut off |

## License

MIT

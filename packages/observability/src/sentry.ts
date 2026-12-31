import type { LogLevel } from "./logger";

export interface ErrorReport {
  /** `"error"` unless told otherwise. */
  level: LogLevel;
  /** False if the error made the request or the operation fail. */
  handled: boolean;
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  /** Low-cardinality values to search by, e.g. the route. */
  tags: Record<string, string>;
  /** Everything else, redacted. */
  fields: Record<string, unknown>;
}

/**
 * Sends an error to a tracking service. It receives the original error, which is
 * **not** redacted. A returned promise is passed to `waitUntil`.
 */
export type ErrorReporter = (error: unknown, report: ErrorReport) => unknown;

/** The part of the Sentry SDK that is used, whichever package it comes from. */
export interface SentryLike {
  captureException(
    error: unknown,
    hint?: {
      captureContext?: {
        level?: "fatal" | "error" | "warning" | "log" | "info" | "debug";
        tags?: Record<string, string>;
        extra?: Record<string, unknown>;
      };
      mechanism?: { type: string; handled: boolean };
    },
  ): string;
  flush(timeout?: number): PromiseLike<boolean>;
}

export interface SentryReporterOptions {
  /** Longest wait for the event to be sent, on serverless. Defaults to `2000`. */
  flushTimeoutMs?: number;
}

/**
 * Reports errors to Sentry, tagged with the correlation and trace IDs so that
 * the matching logs and trace can be found.
 *
 * @example
 * import * as Sentry from "@sentry/nextjs";
 * createObservability({ serviceName: "shop", reporters: [sentryReporter(Sentry)] });
 */
export function sentryReporter(
  sentry: SentryLike,
  options: SentryReporterOptions = {},
): ErrorReporter {
  return (error, { level, handled, correlationId, traceId, spanId, tags, fields }) => {
    sentry.captureException(error, {
      captureContext: {
        level: level === "warn" ? "warning" : level,
        tags: {
          ...tags,
          ...(correlationId ? { correlation_id: correlationId } : {}),
          // Not `trace_id`: Sentry has its own, which may differ.
          ...(traceId ? { "otel.trace_id": traceId } : {}),
          ...(spanId ? { "otel.span_id": spanId } : {}),
        },
        extra: fields,
      },
      mechanism: { type: "nx-safe-suite", handled },
    });
    return sentry.flush(options.flushTimeoutMs ?? 2000);
  };
}

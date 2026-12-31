/**
 * @nx-safe-suite/observability
 * Structured logs, OpenTelemetry traces and metrics, correlation IDs and Sentry
 * reporting for Next.js.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createObservability } from "./observability";
export { consoleSink, otelLogSink } from "./logger";
export { sentryReporter } from "./sentry";

export type {
  CaptureOptions,
  Observability,
  ObservabilityOptions,
  OnRequestError,
  OperationOptions,
} from "./observability";
export type {
  ConsoleSinkOptions,
  LogFields,
  Logger,
  LogLevel,
  LogRecord,
  LogSink,
  OtelLoggerLike,
} from "./logger";
export type { DurationHistogram } from "./metrics";
export type { RedactionOptions } from "./redact";
export type { ErrorReport, ErrorReporter, SentryLike, SentryReporterOptions } from "./sentry";
export type { HeadersLike } from "./context";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

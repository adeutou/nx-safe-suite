import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Attributes, MetricOptions, Span, SpanOptions } from "@opentelemetry/api";
import {
  activeContext,
  CORRELATION_ID_HEADER,
  readCorrelationId,
  runInContext,
  validCorrelationId,
  withCorrelationHeader,
} from "./context";
import type { HeadersLike } from "./context";
import { isError, markReported, wasReported } from "./errors";
import { activeTrace, consoleSink, createLogger } from "./logger";
import type { LogFields, Logger, LogLevel, LogSink } from "./logger";
import { LazyMeter, settle } from "./metrics";
import type { DurationHistogram } from "./metrics";
import { asControlFlow } from "./next";
import { createRedactor } from "./redact";
import type { RedactionOptions } from "./redact";
import type { ErrorReporter } from "./sentry";

const LIBRARY = "@nx-safe-suite/observability";

export interface ObservabilityOptions {
  /** Name of the application, on every log line. */
  serviceName: string;
  /** Release, e.g. the commit SHA. */
  version?: string;
  /** Defaults to `NODE_ENV`. */
  environment?: string;
  /** Lowest level written. Defaults to `"debug"` in development, else `"info"`. */
  level?: LogLevel;
  /** Where logs go. Defaults to the console: text in development, else JSON. */
  sinks?: LogSink[];
  /** Tunes what is hidden from logs and spans. */
  redact?: RedactionOptions;
  /** Where errors are sent, e.g. `[sentryReporter(Sentry)]`. */
  reporters?: ErrorReporter[];
  /**
   * Pass `headers` from `next/headers`, so that Server Actions can read the
   * correlation ID of the request.
   */
  headers?: () => HeadersLike | Promise<HeadersLike>;
  /**
   * Keeps a serverless function alive while errors are sent. Pass `after` from
   * `next/server`, or `waitUntil` from your platform.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface CaptureOptions {
  /** Message of the log line. Defaults to that of the error. */
  message?: string;
  /** Defaults to `"error"`. */
  level?: LogLevel;
  /** Low-cardinality values to search by. */
  tags?: Record<string, string>;
  /** Additional details, redacted. */
  fields?: LogFields;
}

export interface OperationOptions {
  /** Continue an existing correlation, e.g. one stored with a queued job. */
  correlationId?: string;
  attributes?: Attributes;
}

/** What Next.js passes to `onRequestError`. */
export type OnRequestError = (
  error: unknown,
  request: Readonly<{
    path: string;
    method: string;
    headers: Readonly<Record<string, string | string[] | undefined>>;
  }>,
  context: Readonly<{ routerKind: string; routePath: string; routeType: string }>,
) => Promise<void>;

export interface Observability {
  logger: Logger;

  /**
   * Wraps a Route Handler: correlation ID, span, duration metric, one log line
   * per request, and reporting of what it throws.
   *
   * @param route The pattern, e.g. `"/api/users/[id]"`, not the actual path:
   * every distinct value creates a new time series.
   */
  withRoute<Req extends Request, Args extends unknown[]>(
    route: string,
    handler: (req: Req, ...args: Args) => Response | Promise<Response>,
  ): (req: Req, ...args: Args) => Promise<Response>;

  /** Wraps a Server Action, like `withRoute`. */
  withAction<Args extends unknown[], T>(
    name: string,
    action: (...args: Args) => T | Promise<T>,
  ): (...args: Args) => Promise<T>;

  /** Runs a job, a webhook or a queue message with its own correlation ID. */
  operation<T>(name: string, fn: () => T | Promise<T>, options?: OperationOptions): Promise<T>;

  /**
   * Runs `fn` in a span, a child of the active one. The span ends with it, and
   * records what it throws. Returns what `fn` returns.
   */
  span<T>(name: string, fn: (span: Span) => T, options?: Omit<SpanOptions, "root">): T;

  /** Instruments that work even if created before the SDK starts. */
  counter: LazyMeter["counter"];
  upDownCounter: LazyMeter["upDownCounter"];
  gauge: LazyMeter["gauge"];
  histogram(name: string, options?: MetricOptions): DurationHistogram;
  /** A histogram of seconds with suitable buckets. */
  duration(name: string, description?: string): DurationHistogram;

  /** Logs an error you handled and sends it to the reporters, once. */
  captureException(error: unknown, options?: CaptureOptions): void;

  /** Adds fields to every following log line of the current request or job. */
  addContext(fields: LogFields): void;
  /** IDs of the current request or job, for other libraries. */
  ids(): { correlationId?: string; traceId?: string; spanId?: string };
  /**
   * Headers that let the service you call continue the trace. Only send them
   * to services you trust.
   */
  propagationHeaders(): Record<string, string>;

  /** Export it from `instrumentation.ts` to report rendering errors as well. */
  onRequestError: OnRequestError;
}

const KNOWN_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "TRACE",
  "QUERY",
]);

function errorType(error: unknown): string {
  return isError(error) ? error.name : typeof error;
}

function messageOf(error: unknown): string {
  return isError(error) ? error.message : String(error);
}

/**
 * Creates the observability of an application: logs, traces, metrics and error
 * reports that share the same IDs.
 *
 * Traces and metrics go to the OpenTelemetry SDK registered in
 * `instrumentation.ts`. Without one, they cost next to nothing and logs still
 * work.
 *
 * @example
 * export const obs = createObservability({
 *   serviceName: "shop",
 *   reporters: [sentryReporter(Sentry)],
 *   headers,
 *   waitUntil: after,
 * });
 *
 * export const GET = obs.withRoute("/api/orders/[id]", async (req, { params }) => {
 *   const { id } = await params;
 *   obs.logger.info("loading order", { id });
 *   return Response.json(await obs.span("db.order.find", () => findOrder(id)));
 * });
 */
export function createObservability(options: ObservabilityOptions): Observability {
  const { serviceName, version, reporters = [], waitUntil } = options;
  const environment = options.environment ?? process.env.NODE_ENV;
  const development = environment === "development";

  const redact = createRedactor(options.redact);
  const logger = createLogger({
    level: options.level ?? (development ? "debug" : "info"),
    sinks: options.sinks ?? [consoleSink({ pretty: development })],
    redact,
    base: {
      service: serviceName,
      ...(version ? { version } : {}),
      ...(environment ? { environment } : {}),
    },
  });
  const meter = new LazyMeter(serviceName, version);
  const libraryMeter = new LazyMeter(LIBRARY);
  const requestDuration = libraryMeter.duration(
    "http.server.request.duration",
    "Duration of HTTP server requests.",
  );
  const operationDuration = libraryMeter.duration(
    "app.operation.duration",
    "Duration of Server Actions and background operations.",
  );

  // -------------------------------------------------------------------------
  // Spans
  // -------------------------------------------------------------------------

  function cleanAttributes(attributes: Attributes = {}): Attributes {
    return Object.fromEntries(
      Object.entries(attributes).map(([name, value]) => [name, redact(value, name)]),
    ) as Attributes;
  }

  function markFailed(span: Span, error: unknown): void {
    const { name, message, stack } = redact(
      isError(error) ? error : new Error(messageOf(error)),
    ) as { name: string; message: string; stack?: string };
    span.recordException({ name, message, stack });
    span.setAttribute("error.type", errorType(error));
    span.setStatus({ code: SpanStatusCode.ERROR, message });
  }

  function startSpan<T>(
    name: string,
    spanOptions: SpanOptions,
    parent: ReturnType<typeof context.active>,
    fn: (span: Span) => T,
  ): T {
    return trace
      .getTracer(LIBRARY)
      .startActiveSpan(
        name,
        { ...spanOptions, attributes: cleanAttributes(spanOptions.attributes) },
        parent,
        (span) =>
          settle(
            () => fn(span),
            (failure) => {
              if (failure && !asControlFlow(failure.error)) markFailed(span, failure.error);
              span.end();
            },
          ),
      );
  }

  // -------------------------------------------------------------------------
  // Errors
  // -------------------------------------------------------------------------

  /** Logs and reports an error, unless another layer already did. */
  function report(
    error: unknown,
    details: Required<CaptureOptions>,
    handled = false,
  ): Promise<unknown> | undefined {
    if (wasReported(error)) return undefined;
    markReported(error);
    const { message, level, tags, fields } = details;
    logger.log(level, message, { ...tags, ...fields, err: error });

    const sending = reporters.map(async (reporter) =>
      reporter(error, {
        level,
        handled,
        tags,
        fields: redact({ ...activeContext()?.fields, ...fields }) as LogFields,
        ...ids(),
      }),
    );
    if (sending.length === 0) return undefined;
    const sent = Promise.allSettled(sending).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          logger.warn("error reporter failed", { reason: messageOf(result.reason) });
        }
      }
    });
    try {
      waitUntil?.(sent);
    } catch {
      // Outside of a request: the report has been started anyway.
    }
    return sent;
  }

  function captureException(error: unknown, capture: CaptureOptions = {}): void {
    void report(
      error,
      {
        message: capture.message ?? messageOf(error),
        level: capture.level ?? "error",
        tags: capture.tags ?? {},
        fields: capture.fields ?? {},
      },
      true,
    );
  }

  // -------------------------------------------------------------------------
  // Wrappers
  // -------------------------------------------------------------------------

  function withRoute<Req extends Request, Args extends unknown[]>(
    route: string,
    handler: (req: Req, ...args: Args) => Response | Promise<Response>,
  ) {
    return async (req: Req, ...args: Args): Promise<Response> => {
      const start = performance.now();
      const correlationId = readCorrelationId(req.headers) ?? crypto.randomUUID();
      try {
        // Lets libraries that read it from the request use the same one.
        req.headers.set(CORRELATION_ID_HEADER, correlationId);
      } catch {
        // Read-only headers.
      }
      const method = KNOWN_METHODS.has(req.method) ? req.method : "_OTHER";
      const attributes: Attributes = { "http.request.method": method, "http.route": route };

      function finish(status: number, error?: unknown): void {
        const seconds = (performance.now() - start) / 1000;
        const failed = error !== undefined || status >= 500;
        requestDuration.record(seconds, {
          ...attributes,
          "http.response.status_code": status,
          ...(failed
            ? { "error.type": error === undefined ? String(status) : errorType(error) }
            : {}),
        });
        const fields = { method, route, status, durationMs: Math.round(seconds * 1000) };
        if (error !== undefined) {
          // Always one line per request, even if the error was reported before.
          if (wasReported(error)) logger.error("request failed", fields);
          else
            void report(error, {
              message: "request failed",
              level: "error",
              tags: { route, method },
              fields,
            });
        } else {
          logger.log(failed ? "error" : "info", "request completed", fields);
        }
      }

      return runInContext(correlationId, () => {
        // Next.js already opens a span for the request when a SDK is registered.
        const active = trace.getActiveSpan() !== undefined;
        const parent = active
          ? context.active()
          : propagation.extract(context.active(), req.headers, {
              get: (headers, key) => headers.get(key) ?? undefined,
              keys: (headers) => [...headers.keys()],
            });
        const kind = active ? SpanKind.INTERNAL : SpanKind.SERVER;

        return startSpan(`${method} ${route}`, { kind, attributes }, parent, async (span) => {
          let response: Response;
          try {
            response = await handler(req, ...args);
          } catch (error) {
            const flow = asControlFlow(error);
            if (!flow) finish(500, error ?? new Error("undefined was thrown"));
            else if (flow.status) finish(flow.status);
            throw error;
          }
          span.setAttribute("http.response.status_code", response.status);
          if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
          finish(response.status);
          return withCorrelationHeader(response, correlationId);
        });
      });
    };
  }

  async function operation<T>(
    name: string,
    fn: () => T | Promise<T>,
    operationOptions: OperationOptions = {},
  ): Promise<T> {
    const start = performance.now();
    const correlationId =
      validCorrelationId(operationOptions.correlationId) ??
      activeContext()?.correlationId ??
      crypto.randomUUID();

    function finish(error?: unknown): void {
      const seconds = (performance.now() - start) / 1000;
      operationDuration.record(seconds, {
        "operation.name": name,
        ...(error !== undefined ? { "error.type": errorType(error) } : {}),
      });
      const fields = { operation: name, durationMs: Math.round(seconds * 1000) };
      if (error === undefined) {
        logger.debug("operation completed", fields);
      } else {
        const tags = { operation: name };
        void report(error, { message: "operation failed", level: "error", tags, fields });
      }
    }

    return runInContext(correlationId, () =>
      startSpan(
        name,
        { attributes: { ...operationOptions.attributes, "operation.name": name } },
        context.active(),
        async () => {
          try {
            const result = await fn();
            finish();
            return result;
          } catch (error) {
            finish(asControlFlow(error) ? undefined : (error ?? new Error("undefined was thrown")));
            throw error;
          }
        },
      ),
    );
  }

  function withAction<Args extends unknown[], T>(
    name: string,
    action: (...args: Args) => T | Promise<T>,
  ) {
    return async (...args: Args): Promise<T> => {
      let correlationId: string | undefined;
      try {
        const headers = await options.headers?.();
        if (headers) correlationId = readCorrelationId(headers);
      } catch {
        // Called outside of a request, e.g. from a test.
      }
      return operation(name, () => action(...args), { correlationId });
    };
  }

  // -------------------------------------------------------------------------
  // Context
  // -------------------------------------------------------------------------

  function ids() {
    const correlationId = activeContext()?.correlationId;
    return { ...(correlationId ? { correlationId } : {}), ...activeTrace() };
  }

  function propagationHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    propagation.inject(context.active(), headers);
    const span = trace.getActiveSpan()?.spanContext();
    if (!headers.traceparent && span && activeTrace().traceId) {
      // The SDK was registered without a W3C propagator.
      const flags = span.traceFlags.toString(16).padStart(2, "0");
      headers.traceparent = `00-${span.traceId}-${span.spanId}-${flags}`;
    }
    const correlationId = activeContext()?.correlationId;
    if (correlationId) headers["x-correlation-id"] = correlationId;
    return headers;
  }

  const onRequestError: OnRequestError = async (error, request, { routePath, routeType }) => {
    if (asControlFlow(error)) return;
    const { headers, method } = request;
    const correlationId = readCorrelationId({
      get: (name) => {
        const value = headers[name];
        return Array.isArray(value) ? value[0] : value;
      },
    });
    await runInContext(correlationId ?? activeContext()?.correlationId ?? crypto.randomUUID(), () =>
      report(error, {
        message: "request failed",
        level: "error",
        tags: { route: routePath, method, routeType },
        fields: {},
      }),
    );
  };

  return {
    logger,
    withRoute,
    withAction,
    operation,
    span: (name, fn, spanOptions = {}) => startSpan(name, spanOptions, context.active(), fn),
    counter: (name, metricOptions) => meter.counter(name, metricOptions),
    upDownCounter: (name, metricOptions) => meter.upDownCounter(name, metricOptions),
    gauge: (name, metricOptions) => meter.gauge(name, metricOptions),
    histogram: (name, metricOptions) => meter.histogram(name, metricOptions),
    duration: (name, description = "") => meter.duration(name, description),
    captureException,
    addContext(fields) {
      const active = activeContext();
      if (active) Object.assign(active.fields, fields);
    },
    ids,
    propagationHeaders,
    onRequestError,
  };
}

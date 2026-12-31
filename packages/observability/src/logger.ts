import { isSpanContextValid, trace } from "@opentelemetry/api";
import { activeContext } from "./context";
import { isError } from "./errors";
import type { Redactor } from "./redact";

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";

const LEVELS: Record<LogLevel, number> = { debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

/** A finished log line: redacted and JSON-safe. */
export interface LogRecord {
  /** ISO 8601. */
  time: string;
  level: LogLevel;
  message: string;
  service: string;
  version?: string;
  environment?: string;
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  [field: string]: unknown;
}

/** Writes a log line somewhere. Must not block; errors are ignored. */
export type LogSink = (record: LogRecord) => void;

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields | Error): void;
  info(message: string, fields?: LogFields | Error): void;
  warn(message: string, fields?: LogFields | Error): void;
  /** Pass the error itself, or as `err` along with other fields. */
  error(message: string, fields?: LogFields | Error): void;
  fatal(message: string, fields?: LogFields | Error): void;
  log(level: LogLevel, message: string, fields?: LogFields | Error): void;
  /** A logger that adds these fields to every line. */
  child(fields: LogFields): Logger;
  /** To skip expensive work when a level is off. */
  isLevelEnabled(level: LogLevel): boolean;
}

export interface LoggerConfig {
  level: LogLevel;
  sinks: LogSink[];
  redact: Redactor;
  base: Pick<LogRecord, "service" | "version" | "environment">;
}

/** The IDs of the active span, if there is a real one. */
export function activeTrace(): { traceId?: string; spanId?: string } {
  const span = trace.getActiveSpan()?.spanContext();
  return span && isSpanContextValid(span) ? { traceId: span.traceId, spanId: span.spanId } : {};
}

export function createLogger(config: LoggerConfig, bindings: LogFields = {}): Logger {
  const { level: threshold, sinks, redact, base } = config;
  if (!Object.hasOwn(LEVELS, threshold)) {
    throw new Error(
      `createObservability: unknown log level "${threshold}". ` +
        `Expected one of: ${Object.keys(LEVELS).join(", ")}.`,
    );
  }
  const isLevelEnabled = (level: LogLevel) => LEVELS[level] >= LEVELS[threshold];

  function log(level: LogLevel, message: string, input: LogFields | Error = {}): void {
    if (!isLevelEnabled(level)) return;
    try {
      const context = activeContext();
      const fields = redact(
        mergeFields(context?.fields, bindings, isError(input) ? { err: input } : input),
      ) as LogFields;
      const record: LogRecord = {
        time: new Date().toISOString(),
        level,
        message: String(redact(String(message))),
        ...base,
        ...(context ? { correlationId: context.correlationId } : {}),
        ...activeTrace(),
      };
      for (const [name, value] of Object.entries(fields)) {
        // A field must not disguise the level or the trace of the line.
        record[RESERVED.has(name) ? `${name}_` : name] = value;
      }
      for (const sink of sinks) {
        try {
          sink(record);
        } catch {
          // A sink that fails must not affect the others, nor the application.
        }
      }
    } catch {
      // Logging never breaks the caller.
    }
  }

  return {
    log,
    debug: (message, fields) => log("debug", message, fields),
    info: (message, fields) => log("info", message, fields),
    warn: (message, fields) => log("warn", message, fields),
    error: (message, fields) => log("error", message, fields),
    fatal: (message, fields) => log("fatal", message, fields),
    child: (fields) => createLogger(config, { ...bindings, ...fields }),
    isLevelEnabled,
  };
}

/** Like a spread, except that a field that cannot be read does not lose the line. */
function mergeFields(...sources: Array<LogFields | undefined>): LogFields {
  const merged = new Map<string, unknown>();
  for (const source of sources) {
    try {
      for (const key of Object.keys(source ?? {})) {
        try {
          merged.set(key, source?.[key]);
        } catch {
          merged.set(key, "[Unreadable]");
        }
      }
    } catch {
      // Revoked proxy.
    }
  }
  return Object.fromEntries(merged);
}

const RESERVED = new Set([
  "time",
  "level",
  "message",
  "service",
  "version",
  "environment",
  "correlationId",
  "traceId",
  "spanId",
]);

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

export interface ConsoleSinkOptions {
  /** Readable text instead of JSON, for development. Defaults to `false`. */
  pretty?: boolean;
  /**
   * Changes the shape of JSON lines, e.g. to the names your log platform
   * expects.
   */
  format?: (record: LogRecord) => unknown;
}

function prettyPrint(record: LogRecord): string {
  const { time, level, message, service: _s, version: _v, environment: _e, ...rest } = record;
  const { err, traceId: _t, spanId: _p, ...fields } = rest;
  const { stack, ...details } = (err ?? {}) as { stack?: unknown };
  const line = `${time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${message}`;
  const extra = Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
  const error = typeof stack === "string" ? stack : err ? JSON.stringify(details) : "";
  return line + extra + (error ? `\n${error}` : "");
}

/**
 * Writes one JSON object per line to the console, using the method that matches
 * the level so that platforms such as Vercel classify it correctly.
 */
export function consoleSink(options: ConsoleSinkOptions = {}): LogSink {
  const { pretty = false, format = (record) => record } = options;
  return (record) => {
    const line = pretty ? prettyPrint(record) : JSON.stringify(format(record));
    const { level } = record;
    if (level === "error" || level === "fatal") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };
}

/** The part of an `@opentelemetry/api-logs` logger that is used. */
export interface OtelLoggerLike {
  emit(record: {
    timestamp?: number;
    severityNumber?: number;
    severityText?: string;
    body?: string;
    attributes?: Record<string, any>;
  }): void;
}

const SEVERITY: Record<LogLevel, number> = { debug: 5, info: 9, warn: 13, error: 17, fatal: 21 };

/**
 * Sends log lines through the OpenTelemetry Logs SDK.
 *
 * @example
 * import { logs } from "@opentelemetry/api-logs";
 * otelLogSink(logs.getLogger("my-app"));
 */
export function otelLogSink(logger: OtelLoggerLike): LogSink {
  return (record) => {
    // The SDK adds the resource and the active trace itself.
    const { time, level, message, service: _s, version: _v, environment: _e, ...rest } = record;
    const { traceId: _t, spanId: _p, err, ...attributes } = rest;
    const error = err as { name?: unknown; message?: unknown; stack?: unknown } | undefined;
    logger.emit({
      timestamp: Date.parse(time),
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      body: message,
      attributes: {
        ...attributes,
        ...(error
          ? {
              "exception.type": error.name,
              "exception.message": error.message,
              "exception.stacktrace": error.stack,
            }
          : {}),
      },
    });
  };
}

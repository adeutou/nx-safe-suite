import { context, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { createObservability } from "../src/index";
import type { LogRecord, ObservabilityOptions } from "../src/index";

/** Registers a real SDK that keeps everything in memory. */
export function startSdk({ propagator = true } = {}) {
  const spans = new InMemorySpanExporter();
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 3_600_000,
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }),
  );
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  if (propagator) propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  return {
    spans: () => spans.getFinishedSpans(),
    span(name: string) {
      const found = spans.getFinishedSpans().find((span) => span.name === name);
      if (!found) throw new Error(`no span named ${name}`);
      return found;
    },
    async metric(name: string) {
      await reader.forceFlush();
      const last = metricExporter.getMetrics().at(-1);
      return last?.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .find((metric) => metric.descriptor.name === name);
    },
  };
}

export function stopSdk(): void {
  context.disable();
  trace.disable();
  metrics.disable();
  propagation.disable();
}

export function setup(options: Partial<ObservabilityOptions> = {}) {
  const logs: LogRecord[] = [];
  const obs = createObservability({
    serviceName: "shop",
    level: "debug",
    sinks: [(record) => logs.push(record)],
    ...options,
  });
  return { obs, logs, log: (message: string) => logs.find((line) => line.message === message) };
}

/** What `redirect()` and `notFound()` throw. */
export function nextError(digest: string): Error {
  return Object.assign(new Error(digest), { digest });
}

export const get = (headers: Record<string, string> = {}) =>
  new Request("https://shop.test/api/orders/7?token=not-hex", { headers });

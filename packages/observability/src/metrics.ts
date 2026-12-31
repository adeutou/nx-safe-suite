import { metrics } from "@opentelemetry/api";
import type {
  Attributes,
  Counter,
  Gauge,
  Histogram,
  Meter,
  MeterProvider,
  MetricOptions,
  UpDownCounter,
} from "@opentelemetry/api";

/** Seconds, as recommended by the OpenTelemetry semantic conventions. */
export const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

export interface DurationHistogram extends Pick<Histogram, "record"> {
  /** Records how long `fn` takes, in seconds, whether it succeeds or fails. */
  time<T>(fn: () => T, attributes?: Attributes): T;
}

/**
 * Creates instruments on first use. The OpenTelemetry metrics API gives
 * instruments that never record anything to code that runs before the SDK is
 * registered, which module-level instruments often do.
 */
export class LazyMeter {
  constructor(
    private readonly name: string,
    private readonly version?: string,
  ) {}

  private lazy<T>(create: (meter: Meter) => T): () => T {
    let cached: { provider: MeterProvider; instrument: T } | undefined;
    return () => {
      const provider = metrics.getMeterProvider();
      if (cached?.provider !== provider) {
        cached = { provider, instrument: create(provider.getMeter(this.name, this.version)) };
      }
      return cached.instrument;
    };
  }

  counter(name: string, options?: MetricOptions): Pick<Counter, "add"> {
    const get = this.lazy((meter) => meter.createCounter(name, options));
    return { add: (value, attributes) => get().add(value, attributes) };
  }

  upDownCounter(name: string, options?: MetricOptions): Pick<UpDownCounter, "add"> {
    const get = this.lazy((meter) => meter.createUpDownCounter(name, options));
    return { add: (value, attributes) => get().add(value, attributes) };
  }

  gauge(name: string, options?: MetricOptions): Pick<Gauge, "record"> {
    const get = this.lazy((meter) => meter.createGauge(name, options));
    return { record: (value, attributes) => get().record(value, attributes) };
  }

  histogram(name: string, options?: MetricOptions): DurationHistogram {
    const get = this.lazy((meter) => meter.createHistogram(name, options));
    return {
      record: (value, attributes) => get().record(value, attributes),
      time(fn, attributes) {
        const start = performance.now();
        return settle(fn, () => get().record((performance.now() - start) / 1000, attributes));
      },
    };
  }

  /** A histogram of seconds with the recommended buckets. */
  duration(name: string, description: string): DurationHistogram {
    return this.histogram(name, {
      description,
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    });
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Calls `done` when a sync or async function ends, and passes its outcome on.
 * Prisma and Drizzle return thenables that only run once awaited: these are
 * started here, and come back as a regular promise.
 */
export function settle<T>(fn: () => T, done: (failure?: { error: unknown }) => void): T {
  let result: T;
  try {
    result = fn();
  } catch (error) {
    done({ error });
    throw error;
  }
  if (isThenable(result)) {
    return Promise.resolve(result).then(
      (value) => {
        done();
        return value;
      },
      (error: unknown) => {
        done({ error });
        throw error;
      },
    ) as T;
  }
  done();
  return result;
}

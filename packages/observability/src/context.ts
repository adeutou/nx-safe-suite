import { AsyncLocalStorage } from "node:async_hooks";

/** Data shared by everything that runs during one request or job. */
export interface ActiveContext {
  correlationId: string;
  /** Added to every log line, see `addContext`. */
  fields: Record<string, unknown>;
}

/**
 * Next.js bundles `instrumentation.ts` and each route separately, so that a
 * module may exist several times in a process. They must share one context.
 */
const STORAGE_KEY = Symbol.for("@nx-safe-suite/observability/context");

function storage(): AsyncLocalStorage<ActiveContext> {
  const holder = globalThis as { [STORAGE_KEY]?: AsyncLocalStorage<ActiveContext> };
  return (holder[STORAGE_KEY] ??= new AsyncLocalStorage());
}

export function activeContext(): ActiveContext | undefined {
  return storage().getStore();
}

export function runInContext<T>(correlationId: string, fn: () => T): T {
  // Copied: what a nested job adds must not leak to its parent.
  const fields = { ...activeContext()?.fields };
  return storage().run({ correlationId, fields }, fn);
}

// ---------------------------------------------------------------------------
// Correlation ID
// ---------------------------------------------------------------------------

export const CORRELATION_ID_HEADER = "X-Correlation-Id";

/** Clients choose this value, and it ends up in logs and responses. */
const SAFE_ID = /^[\w.:=/+@-]{1,128}$/;

/** Satisfied by `Headers` and by `await headers()`. */
export interface HeadersLike {
  get(name: string): string | null | undefined;
}

export function readCorrelationId(headers: HeadersLike): string | undefined {
  return ["x-correlation-id", "x-request-id"]
    .map((name) => headers.get(name)?.trim())
    .find((id) => id !== undefined && SAFE_ID.test(id));
}

export function validCorrelationId(id: string | undefined): string | undefined {
  return id !== undefined && SAFE_ID.test(id) ? id : undefined;
}

/** Adds the header unless the response has one; copies immutable responses. */
export function withCorrelationHeader(response: Response, correlationId: string): Response {
  if (response.headers.has(CORRELATION_ID_HEADER)) return response;
  try {
    response.headers.set(CORRELATION_ID_HEADER, correlationId);
    return response;
  } catch {
    // Response.redirect(), or a response coming from fetch().
  }
  try {
    const copy = new Response(response.body, response);
    copy.headers.set(CORRELATION_ID_HEADER, correlationId);
    return copy;
  } catch {
    return response;
  }
}

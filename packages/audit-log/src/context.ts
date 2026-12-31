import type { AuditContext } from "./types";

/** Satisfied by `Headers`, `NextRequest["headers"]` and `await headers()`. */
export interface HeadersLike {
  get(name: string): string | null | undefined;
}

export interface AuditHeadersOptions {
  /**
   * Headers searched for the correlation ID, in order.
   * Defaults to `["x-correlation-id", "x-request-id"]`.
   */
  correlationHeaders?: string[];
  /**
   * Number of trusted reverse proxies that append to `X-Forwarded-For`. The IP
   * is read that many places from the right, since everything further left can
   * be forged by the client.
   * Defaults to `0`: no IP is recorded.
   */
  trustedProxies?: number;
}

/** Client-controlled value: keep it short and free of anything surprising. */
const SAFE_ID = /^[\w.:=/+@-]{1,128}$/;
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(-.*)?$/;
const MAX_USER_AGENT_LENGTH = 512;

/** Parses a W3C `traceparent` header; returns `undefined` if it is invalid. */
export function parseTraceparent(
  header: string | null | undefined,
): { traceId: string; spanId: string } | undefined {
  const match = TRACEPARENT.exec(header?.trim() ?? "");
  if (!match) return undefined;
  const [, version, traceId = "", spanId = "", extra] = match;
  if (version === "ff" || (version === "00" && extra !== undefined)) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId };
}

/**
 * Reads the correlation ID, trace ID, user agent and (behind declared proxies)
 * the IP from request headers. Malformed IDs are ignored.
 *
 * @example
 * createAuditLog({
 *   transports,
 *   context: async () => {
 *     const [context, session] = [auditContextFromHeaders(await headers()), await auth()];
 *     return { ...context, actor: { ...context.actor, id: session?.user.id } };
 *   },
 * });
 */
export function auditContextFromHeaders(
  headers: HeadersLike,
  options: AuditHeadersOptions = {},
): AuditContext {
  const { correlationHeaders = ["x-correlation-id", "x-request-id"], trustedProxies = 0 } = options;

  const context: AuditContext = { ...parseTraceparent(headers.get("traceparent")) };

  const correlationId = correlationHeaders
    .map((name) => headers.get(name)?.trim())
    .find((value) => value !== undefined && SAFE_ID.test(value));
  if (correlationId) context.correlationId = correlationId;

  const userAgent = headers.get("user-agent")?.slice(0, MAX_USER_AGENT_LENGTH);
  const ip =
    trustedProxies > 0
      ? headers.get("x-forwarded-for")?.split(",").at(-trustedProxies)?.trim()
      : undefined;
  if (userAgent || ip) {
    context.actor = { ...(ip ? { ip } : {}), ...(userAgent ? { userAgent } : {}) };
  }
  return context;
}

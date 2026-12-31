import type { ApiLinks, HeadersInput } from "./types";

/** Response header carrying the correlation ID. */
export const CORRELATION_ID_HEADER = "X-Correlation-Id";

/** Clients choose this value, and it ends up in responses and logs. */
const SAFE_ID = /^[\w.:=/+@-]{1,128}$/;

export function validCorrelationId(id: string | null | undefined): string | undefined {
  return id && SAFE_ID.test(id) ? id : undefined;
}

const generatedIds = new WeakMap<Request, string>();

/**
 * The correlation ID of a request: its `X-Correlation-Id` or `X-Request-Id`
 * header, or else a generated one, which stays the same for this request.
 */
export function getCorrelationId(req: Request): string {
  const received =
    validCorrelationId(req.headers.get("x-correlation-id")) ??
    validCorrelationId(req.headers.get("x-request-id"));
  if (received) return received;
  let id = generatedIds.get(req);
  if (!id) generatedIds.set(req, (id = crypto.randomUUID()));
  return id;
}

export function applyCorrelationId(headers: Headers, id: string | undefined): void {
  const valid = validCorrelationId(id);
  if (valid) headers.set(CORRELATION_ID_HEADER, valid);
}

/** `overrides` replace defaults of the same name, and keep their own repetitions. */
export function mergeHeaders(defaults: Record<string, string>, overrides?: HeadersInput): Headers {
  const headers = new Headers(defaults);
  const replaced = new Set<string>();
  // Going through Headers makes names case-insensitive; Set-Cookie stays split.
  new Headers(overrides).forEach((value, name) => {
    if (replaced.has(name)) {
      headers.append(name, value);
    } else {
      headers.set(name, value);
      replaced.add(name);
    }
  });
  return headers;
}

/** Percent-encodes what a header or a `Link` target cannot contain. */
export function uriForHeader(uri: string): string {
  return uri.replace(/[^\x21-\x7e]|[<>"]/gu, (char) =>
    encodeURIComponent(/\p{Cs}/u.test(char) ? "\uFFFD" : char),
  );
}

/** Formats links for the `Link` header (RFC 8288). */
export function formatLinkHeader(links: ApiLinks): string {
  return Object.entries(links)
    .filter(([rel]) => /^[\w.:/-]+$/.test(rel))
    .map(([rel, uri]) => `<${uriForHeader(uri)}>; rel="${rel}"`)
    .join(", ");
}

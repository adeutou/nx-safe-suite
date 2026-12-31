import {
  applyCorrelationId,
  formatLinkHeader,
  mergeHeaders,
  uriForHeader,
  validCorrelationId,
} from "./headers";
import { buildPaginationMeta } from "./pagination";
import type { ApiSuccessResponse, CommonOptions, SuccessOptions } from "./types";

function buildSuccessBody<T>(data: T, opts: SuccessOptions): ApiSuccessResponse<T> {
  const { links, pagination, meta: extraMeta } = opts;
  const correlationId = validCorrelationId(opts.correlationId);

  return {
    // `undefined` would remove the member from the JSON.
    data: data === undefined ? (null as T) : data,
    meta: {
      timestamp: new Date().toISOString(),
      ...extraMeta,
      ...(pagination ? { pagination: buildPaginationMeta(pagination) } : {}),
      ...(correlationId ? { correlationId } : {}),
    },
    ...(links ? { links } : {}),
  };
}

function success<T>(
  status: number,
  data: T,
  opts: SuccessOptions,
  defaults: Record<string, string> = {},
): Response {
  const link = opts.linkHeader && opts.links ? formatLinkHeader(opts.links) : "";
  const headers = mergeHeaders(
    { "Content-Type": "application/json", ...(link ? { Link: link } : {}), ...defaults },
    opts.headers,
  );
  applyCorrelationId(headers, opts.correlationId);
  return Response.json(buildSuccessBody(data, opts), { status, headers });
}

/**
 * 200 OK — standard success response.
 *
 * @example
 * return ok(user, { links: { self: `/api/users/${user.id}` } });
 */
export function ok<T>(data: T, opts: SuccessOptions = {}): Response {
  return success(opts.status ?? 200, data, opts);
}

/**
 * 201 Created — resource was successfully created.
 * Automatically sets the `Location` header when `links.self` is provided.
 *
 * @example
 * return created(newUser, { links: { self: `/api/users/${newUser.id}` } });
 */
export function created<T>(data: T, opts: SuccessOptions = {}): Response {
  const self = opts.links?.self;
  return success(201, data, opts, self ? { Location: uriForHeader(self) } : {});
}

/**
 * 202 Accepted — request accepted for async processing.
 *
 * @example
 * return accepted({ jobId: "abc-123" });
 */
export function accepted<T>(data: T, opts: SuccessOptions = {}): Response {
  return success(202, data, opts);
}

/**
 * 204 No Content — success with no body (e.g. DELETE).
 * Returns an empty Response; do not pass data.
 *
 * @example
 * return noContent();
 */
export function noContent(opts: CommonOptions = {}): Response {
  const headers = mergeHeaders({}, opts.headers);
  applyCorrelationId(headers, opts.correlationId);
  return new Response(null, { status: 204, headers });
}

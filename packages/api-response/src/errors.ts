import { applyCorrelationId, mergeHeaders, validCorrelationId } from "./headers";
import type { ApiErrorResponse, ErrorOptions } from "./types";

const PROBLEM_CONTENT_TYPE = "application/problem+json";
const DEFAULT_SERVER_ERROR_DETAIL = "An unexpected error occurred. Please try again later.";

/** Standard phrases (RFC 9110 and the IANA registry), as RFC 9457 §4.2.1 asks. */
const STATUS_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Content Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  421: "Misdirected Request",
  422: "Unprocessable Content",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  511: "Network Authentication Required",
};

const STANDARD_MEMBERS = new Set([
  "type",
  "title",
  "status",
  "detail",
  "instance",
  "code",
  "errors",
  "correlationId",
  "meta",
]);

function buildErrorBody(status: number, opts: ErrorOptions): ApiErrorResponse {
  const correlationId = validCorrelationId(opts.correlationId);
  const extensions = Object.entries(opts.extensions ?? {}).filter(
    ([name]) => !STANDARD_MEMBERS.has(name),
  );
  return {
    type: opts.type ?? "about:blank",
    title: opts.title ?? STATUS_TITLES[status] ?? "Error",
    status,
    ...(opts.detail ? { detail: opts.detail } : {}),
    ...(opts.instance ? { instance: opts.instance } : {}),
    ...(opts.code ? { code: opts.code } : {}),
    ...(opts.errors?.length ? { errors: opts.errors } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(opts.meta ? { meta: opts.meta } : {}),
    ...Object.fromEntries(extensions),
  };
}

function formatRetryAfter(value: number | Date): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toUTCString();
  }
  return Number.isFinite(value) ? String(Math.max(0, Math.ceil(value))) : undefined;
}

/** Whether `status` can be the status of an error response. */
export function isErrorStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status <= 599;
}

/**
 * Generic error response builder. Use the shorthand helpers below for
 * common HTTP error codes.
 *
 * The response `Content-Type` is set to `application/problem+json`
 * as required by RFC 9457.
 *
 * @throws RangeError if `status` is not between 400 and 599.
 *
 * @example
 * return error(418, { detail: "I'm a teapot", code: "TEAPOT" });
 */
export function error(status: number, opts: ErrorOptions = {}): Response {
  if (!isErrorStatus(status)) {
    throw new RangeError(`error: ${status} is not an error status (400 to 599).`);
  }
  const retryAfter = opts.retryAfter === undefined ? undefined : formatRetryAfter(opts.retryAfter);
  const headers = mergeHeaders(
    {
      "Content-Type": PROBLEM_CONTENT_TYPE,
      // Mandatory on a 401 (RFC 9110 §11.6.1).
      ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
      ...(retryAfter !== undefined ? { "Retry-After": retryAfter } : {}),
    },
    opts.headers,
  );
  applyCorrelationId(headers, opts.correlationId);
  return Response.json(buildErrorBody(status, opts), { status, headers });
}

/**
 * 400 Bad Request — malformed request syntax or invalid parameters.
 *
 * @example
 * return badRequest({ detail: "Missing required field: email", code: "MISSING_FIELD" });
 */
export function badRequest(opts: ErrorOptions = {}): Response {
  return error(400, opts);
}

/**
 * 401 Unauthorized — authentication is required and has failed or not been provided.
 * Sends `WWW-Authenticate: Bearer` unless `headers` says otherwise.
 *
 * @example
 * return unauthorized({ detail: "Bearer token is missing or expired." });
 */
export function unauthorized(opts: ErrorOptions = {}): Response {
  return error(401, opts);
}

/**
 * 403 Forbidden — authenticated but not permitted.
 *
 * @example
 * return forbidden({ detail: "Admin role required.", code: "INSUFFICIENT_PERMISSIONS" });
 */
export function forbidden(opts: ErrorOptions = {}): Response {
  return error(403, opts);
}

/**
 * 404 Not Found.
 *
 * @example
 * return notFound({ detail: `User ${id} not found.`, code: "USER_NOT_FOUND" });
 */
export function notFound(opts: ErrorOptions = {}): Response {
  return error(404, opts);
}

/**
 * 409 Conflict — state conflict (e.g. duplicate resource).
 *
 * @example
 * return conflict({ detail: "Email already in use.", code: "DUPLICATE_EMAIL" });
 */
export function conflict(opts: ErrorOptions = {}): Response {
  return error(409, opts);
}

/**
 * 422 Unprocessable Content — validation errors on request body/params.
 * Pass `errors` for field-level details.
 *
 * @example
 * return unprocessable({
 *   detail: "Validation failed.",
 *   code: "VALIDATION_ERROR",
 *   errors: [{ pointer: "/body/email", message: "Invalid email address." }],
 * });
 */
export function unprocessable(opts: ErrorOptions = {}): Response {
  return error(422, opts);
}

/**
 * 429 Too Many Requests — rate limit exceeded.
 * Pass `retryAfter` (seconds) to set the `Retry-After` header.
 *
 * @example
 * return tooManyRequests({ detail: "Rate limit exceeded.", retryAfter: 60 });
 */
export function tooManyRequests(opts: ErrorOptions = {}): Response {
  return error(429, opts);
}

/**
 * 405 Method Not Allowed. Lists the supported methods in the `Allow` header, as
 * HTTP requires.
 *
 * @example
 * return methodNotAllowed(["GET", "POST"]);
 */
export function methodNotAllowed(allow: readonly string[], opts: ErrorOptions = {}): Response {
  return error(405, { ...opts, headers: mergeHeaders({ Allow: allow.join(", ") }, opts.headers) });
}

/** 415 Unsupported Media Type — the request body has the wrong `Content-Type`. */
export function unsupportedMediaType(opts: ErrorOptions = {}): Response {
  return error(415, opts);
}

/**
 * 503 Service Unavailable — overload or maintenance.
 *
 * @example
 * return serviceUnavailable({ code: "MAINTENANCE", retryAfter: 120 });
 */
export function serviceUnavailable(opts: ErrorOptions = {}): Response {
  return error(503, opts);
}

/**
 * 500 Internal Server Error.
 * Detail is intentionally vague by default to avoid leaking internals.
 *
 * @example
 * return internalServerError({ code: "DB_CONNECTION_FAILED" });
 */
export function internalServerError(opts: ErrorOptions = {}): Response {
  return error(500, { ...opts, detail: opts.detail ?? DEFAULT_SERVER_ERROR_DETAIL });
}

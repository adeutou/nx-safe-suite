/**
 * Core type definitions for @nx-safe-suite/api-response.
 * All public shapes are defined here so consumers can import types
 * without pulling in any runtime code.
 */

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/**
 * HATEOAS link object. Each entry is a relation name → URL.
 * Common relations: "self", "next", "prev", "first", "last".
 */
export type ApiLinks = Record<string, string>;

// ---------------------------------------------------------------------------
// Success envelope
// ---------------------------------------------------------------------------

/** Offset-based pagination metadata. */
export interface OffsetPaginationMeta {
  kind: "offset";
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

/** Cursor-based pagination metadata. */
export interface CursorPaginationMeta {
  kind: "cursor";
  /**
   * Same value as `nextCursor`.
   * @deprecated Read `nextCursor`.
   */
  cursor: string | null;
  /** Cursor of the next page, `null` on the last one. */
  nextCursor: string | null;
  /** Cursor of the previous page, `null` on the first one or if unsupported. */
  prevCursor: string | null;
  /** Page size, when known. */
  limit?: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
  /** Optional: total item count (may be omitted for performance). */
  total?: number;
}

export type PaginationMeta = OffsetPaginationMeta | CursorPaginationMeta;

/**
 * Generic `meta` block attached to success responses. `P` is the kind of
 * pagination, when it is known to be there.
 */
export interface ApiSuccessMeta<P extends PaginationMeta | undefined = PaginationMeta | undefined> {
  /** ISO 8601 timestamp of when the response was generated. */
  timestamp: string;
  /** Pagination info — present only on paginated responses. */
  pagination?: P;
  /** ID to quote when reporting a problem, also in `X-Correlation-Id`. */
  correlationId?: string;
  /** Arbitrary extra metadata the caller wants to surface. */
  [key: string]: unknown;
}

/**
 * Success envelope.
 *
 * ```json
 * {
 *   "data": { "id": "123", "name": "Albert" },
 *   "meta": { "timestamp": "2026-07-07T…" },
 *   "links": { "self": "/api/users/123" }
 * }
 * ```
 */
export interface ApiSuccessResponse<T> {
  data: T;
  meta: ApiSuccessMeta;
  links?: ApiLinks;
}

/** A page of `T` whose `meta.pagination` is always present. */
export interface ApiPaginatedResponse<T, P extends PaginationMeta = PaginationMeta> {
  data: T[];
  meta: ApiSuccessMeta<P> & { pagination: P };
  links?: ApiLinks;
}

export type OffsetPaginatedResponse<T> = ApiPaginatedResponse<T, OffsetPaginationMeta>;
export type CursorPaginatedResponse<T> = ApiPaginatedResponse<T, CursorPaginationMeta>;

// ---------------------------------------------------------------------------
// Error envelope — RFC 9457 (Problem Details for HTTP APIs)
// ---------------------------------------------------------------------------

/**
 * A single field-level validation error.
 * Attached to the `errors` array on 422 responses.
 */
export interface ApiFieldError {
  /** JSON Pointer (RFC 6901) to the offending field, e.g. "/body/email". */
  pointer: string;
  /** Human-readable message for this field. */
  message: string;
  /** Machine-readable reason, e.g. "too_small". */
  code?: string;
}

/**
 * RFC 9457 Problem Details error envelope, extended with:
 * - `code`: a machine-readable business error code (e.g. "USER_NOT_FOUND")
 * - `errors`: field-level validation errors (for 422 responses)
 * - `correlationId`: the ID to quote when reporting the problem
 * - `meta`: arbitrary extra context
 *
 * ```json
 * {
 *   "type": "https://api.example.com/problems/validation-error",
 *   "title": "Unprocessable Entity",
 *   "status": 422,
 *   "detail": "One or more fields failed validation.",
 *   "instance": "/api/users",
 *   "code": "VALIDATION_ERROR",
 *   "errors": [{ "pointer": "/body/email", "message": "Invalid email" }]
 * }
 * ```
 */
export interface ApiErrorResponse {
  /** URI identifying the problem type. Use "about:blank" for generic errors. */
  type: string;
  /** Short, human-readable summary of the problem type. */
  title: string;
  /** HTTP status code. */
  status: number;
  /** Human-readable explanation of this specific occurrence. */
  detail?: string;
  /** URI reference identifying this specific occurrence (usually the request path). */
  instance?: string;
  /** Machine-readable business error code for programmatic handling. */
  code?: string;
  /** Field-level errors, populated on 422 Unprocessable Entity responses. */
  errors?: ApiFieldError[];
  /** ID to quote when reporting the problem, also in `X-Correlation-Id`. */
  correlationId?: string;
  /** Arbitrary extra context. */
  meta?: Record<string, unknown>;
  /** Extension members specific to the problem type (RFC 9457 §3.2). */
  [extension: string]: unknown;
}

// ---------------------------------------------------------------------------
// Options passed to helper functions
// ---------------------------------------------------------------------------

export interface OffsetPaginationOptions {
  kind: "offset";
  page: number;
  limit: number;
  total: number;
}

export interface CursorPaginationOptions {
  kind: "cursor";
  /** Alias of `nextCursor`. */
  cursor?: string | null;
  /** Cursor of the next page, `null` on the last one. */
  nextCursor?: string | null;
  /** Cursor of the previous page, `null` on the first one. */
  prevCursor?: string | null;
  limit?: number;
  /** Defaults to whether there is a next cursor. */
  hasNextPage?: boolean;
  /** Defaults to whether there is a previous cursor. */
  hasPrevPage?: boolean;
  total?: number;
}

export type PaginationOptions = OffsetPaginationOptions | CursorPaginationOptions;

/** Any form accepted by `new Headers()`. */
export type HeadersInput = Headers | Record<string, string> | Array<[string, string]>;

export interface CommonOptions {
  /**
   * Extra headers to include in the Response. They replace the default ones,
   * whatever their case; repeated entries such as `Set-Cookie` are all kept.
   */
  headers?: HeadersInput;
  /**
   * Added to the body and to the `X-Correlation-Id` header. Filled in by
   * `forRequest` and `withErrorHandling`. Ignored unless it has 1 to 128
   * letters, digits or `_ . : = / + @ -`.
   */
  correlationId?: string;
}

export interface SuccessOptions extends CommonOptions {
  /** HATEOAS links to include in the response. */
  links?: ApiLinks;
  /** Also send `links` as a `Link` header (RFC 8288). Defaults to `false`. */
  linkHeader?: boolean;
  /** Pagination options — triggers inclusion of pagination meta. */
  pagination?: PaginationOptions;
  /** Any extra key/value pairs to merge into the `meta` block. */
  meta?: Record<string, unknown>;
  /** HTTP status code override (default depends on helper, e.g. 200 for ok()). */
  status?: number;
}

export interface ErrorOptions extends CommonOptions {
  /** Explanation of this occurrence. Sent to the client: no internals. */
  detail?: string;
  /** URI reference of this occurrence (usually the request path). */
  instance?: string;
  code?: string;
  errors?: ApiFieldError[];
  meta?: Record<string, unknown>;
  /** Override the default problem type URI. */
  type?: string;
  /**
   * Summary of the problem type. Should not vary between occurrences, and only
   * be changed along with `type`. Defaults to the standard HTTP phrase.
   */
  title?: string;
  /**
   * Top-level members specific to the problem type, e.g. `{ balance: 30 }`.
   * They cannot replace the standard ones.
   */
  extensions?: Record<string, unknown>;
  /** Seconds or date for the `Retry-After` header. */
  retryAfter?: number | Date;
}

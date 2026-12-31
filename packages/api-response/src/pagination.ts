import { ApiError } from "./api-error";
import { searchParamsOf } from "./validation";
import type { SchemaLike } from "./validation";
import type {
  ApiLinks,
  CursorPaginationMeta,
  CursorPaginationOptions,
  OffsetPaginationMeta,
  OffsetPaginationOptions,
  PaginationMeta,
  PaginationOptions,
} from "./types";

export function buildOffsetMeta(opts: OffsetPaginationOptions): OffsetPaginationMeta {
  const totalPages = opts.limit > 0 ? Math.ceil(opts.total / opts.limit) : 1;
  return {
    kind: "offset",
    page: opts.page,
    limit: opts.limit,
    total: opts.total,
    totalPages,
    hasNextPage: opts.page < totalPages,
    hasPrevPage: opts.page > 1,
  };
}

export function buildCursorMeta(opts: CursorPaginationOptions): CursorPaginationMeta {
  const nextCursor = opts.nextCursor ?? opts.cursor ?? null;
  const prevCursor = opts.prevCursor ?? null;
  return {
    kind: "cursor",
    cursor: nextCursor,
    nextCursor,
    prevCursor,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    hasNextPage: opts.hasNextPage ?? nextCursor !== null,
    hasPrevPage: opts.hasPrevPage ?? prevCursor !== null,
    ...(opts.total !== undefined ? { total: opts.total } : {}),
  };
}

export function buildPaginationMeta(opts: PaginationOptions): PaginationMeta {
  if (opts.kind === "offset") return buildOffsetMeta(opts);
  return buildCursorMeta(opts);
}

// ---------------------------------------------------------------------------
// Reading the query
// ---------------------------------------------------------------------------

/** A request, a URL or its search parameters. */
export type QuerySource = Request | URL | URLSearchParams | string;

export interface PageQueryOptions {
  /** Page size when the client does not ask for one. Defaults to `20`. */
  defaultLimit?: number;
  /** Larger requested sizes are reduced to this one. Defaults to `100`. */
  maxLimit?: number;
}

export interface OffsetQuery {
  page: number;
  limit: number;
  /** Rows to skip, i.e. SQL `OFFSET`. */
  skip: number;
}

function invalidParameter(name: string, message: string): ApiError {
  return new ApiError({
    status: 400,
    code: "INVALID_QUERY",
    detail: `Invalid query parameter "${name}".`,
    errors: [{ pointer: `/query/${name}`, message }],
  });
}

function readPositiveInteger(params: URLSearchParams, name: string, fallback: number): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
  if (value < 1) throw invalidParameter(name, "Must be a positive integer.");
  return value;
}

function readLimit(params: URLSearchParams, options: PageQueryOptions): number {
  const { defaultLimit = 20, maxLimit = 100 } = options;
  return Math.min(readPositiveInteger(params, "limit", defaultLimit), maxLimit);
}

/**
 * Reads `?page=2&limit=20`.
 *
 * @throws ApiError 400 if a parameter is not a positive integer.
 */
export function parseOffsetQuery(source: QuerySource, options: PageQueryOptions = {}): OffsetQuery {
  const params = searchParamsOf(source);
  const limit = readLimit(params, options);
  const page = readPositiveInteger(params, "page", 1);
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) throw invalidParameter("page", "Is too large.");
  return { page, limit, skip };
}

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

type Direction = "next" | "prev";

const MAX_CURSOR_LENGTH = 4096;

/**
 * Makes an opaque, URL-safe cursor from the sort key of a row. The content is
 * encoded, not encrypted or signed: clients can read and forge it.
 */
export function encodeCursor(key: unknown, direction: Direction = "next"): string {
  const bytes = new TextEncoder().encode(JSON.stringify([direction, key]));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Reads a cursor made by `encodeCursor` and validates its content.
 *
 * @throws ApiError 400 `INVALID_CURSOR` if it is malformed.
 */
export async function decodeCursor<T>(
  cursor: string,
  schema: SchemaLike<T>,
): Promise<{ key: T; direction: Direction }> {
  if (cursor.length <= MAX_CURSOR_LENGTH) {
    let decoded: unknown;
    try {
      const binary = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      decoded = undefined;
    }
    if (Array.isArray(decoded) && decoded.length === 2) {
      const [direction, key] = decoded as [unknown, unknown];
      const result = await schema.safeParseAsync(key);
      if (result.success && (direction === "next" || direction === "prev")) {
        return { key: result.data, direction };
      }
    }
  }
  throw new ApiError({
    status: 400,
    code: "INVALID_CURSOR",
    detail: "The pagination cursor is invalid.",
    errors: [{ pointer: "/query/cursor", message: "Invalid cursor." }],
  });
}

export interface CursorQueryOptions<T> extends PageQueryOptions {
  /**
   * Zod schema of the sort key. Required because clients can forge cursors and
   * the key ends up in a database query.
   */
  schema: SchemaLike<T>;
}

export interface CursorQuery<T> {
  /** Sort key to start from, `null` for the first page. */
  key: T | null;
  /** `"prev"` means reading backwards: reverse the comparison and the order. */
  direction: Direction;
  limit: number;
}

/**
 * Reads `?cursor=...&limit=20`.
 *
 * @throws ApiError 400 if a parameter is invalid.
 */
export async function parseCursorQuery<T>(
  source: QuerySource,
  options: CursorQueryOptions<T>,
): Promise<CursorQuery<T>> {
  const params = searchParamsOf(source);
  const limit = readLimit(params, options);
  const cursor = params.get("cursor");
  if (!cursor) return { key: null, direction: "next", limit };
  return { ...(await decodeCursor(cursor, options.schema)), limit };
}

export interface CursorPageOptions<Row> {
  /** What `parseCursorQuery` returned. */
  query: CursorQuery<unknown>;
  /** Sort key of a row. Must identify it: add the ID to a non-unique column. */
  getKey: (row: Row) => unknown;
  total?: number;
}

export interface CursorPage<Row> {
  items: Row[];
  /** Pass it to `ok(items, { pagination })`. */
  pagination: CursorPaginationMeta;
}

/**
 * Turns up to `limit + 1` rows into a page. The extra row tells whether there
 * is another page, without counting. Rows read backwards are put back in order.
 *
 * @example
 * const query = await parseCursorQuery(req, { schema: z.object({ id: z.string() }) });
 * const rows = await db.post.findMany({
 *   take: query.limit + 1,
 *   where: query.key ? { id: { [query.direction === "next" ? "gt" : "lt"]: query.key.id } } : {},
 *   orderBy: { id: query.direction === "next" ? "asc" : "desc" },
 * });
 * const { items, pagination } = buildCursorPage(rows, { query, getKey: ({ id }) => ({ id }) });
 * return ok(items, { pagination });
 */
export function buildCursorPage<Row>(
  rows: readonly Row[],
  options: CursorPageOptions<Row>,
): CursorPage<Row> {
  const { query, getKey, total } = options;
  const backwards = query.direction === "prev";
  const hasMore = rows.length > query.limit;
  const items = rows.slice(0, query.limit);
  if (backwards) items.reverse();

  const first = items[0];
  const last = items[items.length - 1];
  // Coming from a page means that it exists on the other side.
  const hasNext = backwards ? query.key !== null : hasMore;
  const hasPrev = backwards ? hasMore : query.key !== null;
  return {
    items,
    pagination: buildCursorMeta({
      kind: "cursor",
      nextCursor: hasNext && last !== undefined ? encodeCursor(getKey(last), "next") : null,
      prevCursor: hasPrev && first !== undefined ? encodeCursor(getKey(first), "prev") : null,
      limit: query.limit,
      ...(total !== undefined ? { total } : {}),
    }),
  };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/**
 * Builds the `self`, `first`, `prev`, `next` and `last` links that apply, from
 * the current URL. Other query parameters are kept. Links are relative, so that
 * a forged `Host` header cannot end up in them.
 */
export function buildPaginationLinks(
  source: Request | URL | string,
  pagination: PaginationOptions | PaginationMeta,
): ApiLinks {
  const url =
    source instanceof URL
      ? source
      : new URL(typeof source === "string" ? source : source.url, "http://localhost");
  const link = (name: string, value: string | null): string => {
    const params = new URLSearchParams(url.search);
    if (value === null) params.delete(name);
    else params.set(name, value);
    const search = params.toString();
    return url.pathname + (search ? `?${search}` : "");
  };

  const links: ApiLinks = { self: url.pathname + url.search };
  if (pagination.kind === "offset") {
    const { page, totalPages, hasNextPage, hasPrevPage } = buildOffsetMeta(pagination);
    links.first = link("page", "1");
    // Past the end, the previous page is the last one that exists.
    if (hasPrevPage) links.prev = link("page", String(Math.max(1, Math.min(page - 1, totalPages))));
    if (hasNextPage) links.next = link("page", String(page + 1));
    if (totalPages > 0) links.last = link("page", String(totalPages));
  } else {
    const { nextCursor, prevCursor } = buildCursorMeta(pagination);
    links.first = link("cursor", null);
    if (prevCursor !== null) links.prev = link("cursor", prevCursor);
    if (nextCursor !== null) links.next = link("cursor", nextCursor);
  }
  return links;
}

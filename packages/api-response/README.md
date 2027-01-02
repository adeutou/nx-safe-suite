# @nx-safe-suite/api-response

> RFC 9457 compliant, typed API response helpers for Next.js.

[![npm version](https://img.shields.io/npm/v/@nx-safe-suite/api-response)](https://www.npmjs.com/package/@nx-safe-suite/api-response)
[![license](https://img.shields.io/npm/l/@nx-safe-suite/api-response)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

## Why

Every Next.js API route eventually needs the same five things: a consistent success envelope, RFC-compliant error shapes, pagination metadata, HATEOAS links, and the right `Content-Type` headers. Without a shared convention, teams end up with `{ data }` on one route, `{ result }` on another, and `{ error: "msg" }` on a third — making front-end code brittle and error-prone.

`@nx-safe-suite/api-response` gives you a small set of typed helpers that produce consistent, predictable JSON — and nothing else. Every helper is a function that returns a standard `Response`, and `withErrorHandling` turns whatever your handlers throw into the same error shape.

## Installation

```bash
pnpm add @nx-safe-suite/api-response
```

No peer dependencies required. The validation helpers accept Zod 3 and Zod 4 schemas, if you use Zod.

## Quick start

```ts
// app/api/users/[id]/route.ts
import { forRequest, parseInput, withErrorHandling } from "@nx-safe-suite/api-response";
import { z } from "zod";

const ParamsSchema = z.object({ id: z.uuid() });

export const GET = withErrorHandling(
  async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
    const api = forRequest(req);
    const { id } = await parseInput(ParamsSchema, await params, "params");
    const user = await db.user.findUnique({ where: { id } });

    if (!user) return api.notFound({ code: "USER_NOT_FOUND" });
    return api.ok(user, { links: { self: `/api/users/${user.id}` } });
  },
);
```

- `withErrorHandling` turns thrown errors into problem responses.
- `forRequest` adds the correlation ID and, for errors, the request path.

Both are optional: `ok`, `notFound` and the other helpers can be imported and used on their own.

Or use the `ApiResponse` namespace if you prefer a single import:

```ts
import { ApiResponse } from "@nx-safe-suite/api-response";

return ApiResponse.ok(user);
return ApiResponse.forbidden({ code: "INSUFFICIENT_PERMISSIONS" });
```

## Response shapes

### Success — `{ data, meta, links? }`

```json
{
  "data": { "id": "123", "name": "Albert" },
  "meta": {
    "timestamp": "2026-07-07T12:00:00.000Z",
    "correlationId": "0b0c6f0e-6f0a-4f43-9d0e-0c8a3f1f1d55"
  },
  "links": {
    "self": "/api/users/123"
  }
}
```

### Error — RFC 9457 Problem Details

```json
{
  "type": "about:blank",
  "title": "Not Found",
  "status": 404,
  "detail": "User 123 not found.",
  "instance": "/api/users/123",
  "code": "USER_NOT_FOUND",
  "correlationId": "0b0c6f0e-6f0a-4f43-9d0e-0c8a3f1f1d55"
}
```

Error responses use `Content-Type: application/problem+json` as required by RFC 9457. `code`, `errors`, `correlationId` and `meta` are extension members, which the RFC allows.

## Success helpers

| Helper                  | Status | Notes                                                |
| ----------------------- | ------ | ---------------------------------------------------- |
| `ok(data, opts?)`       | 200    | Standard success                                     |
| `created(data, opts?)`  | 201    | Sets `Location` header when `links.self` is provided |
| `accepted(data, opts?)` | 202    | For async jobs                                       |
| `noContent(opts?)`      | 204    | Empty body — for DELETE etc.                         |

## Error helpers

| Helper                           | Status                                        |
| -------------------------------- | --------------------------------------------- |
| `badRequest(opts?)`              | 400                                           |
| `unauthorized(opts?)`            | 401 — sets `WWW-Authenticate: Bearer`         |
| `forbidden(opts?)`               | 403                                           |
| `notFound(opts?)`                | 404                                           |
| `conflict(opts?)`                | 409                                           |
| `methodNotAllowed(allow, opts?)` | 405 — sets `Allow`                            |
| `unsupportedMediaType(opts?)`    | 415                                           |
| `unprocessable(opts?)`           | 422 — accepts `errors` for field-level detail |
| `tooManyRequests(opts?)`         | 429 — usually with `retryAfter`               |
| `internalServerError(opts?)`     | 500                                           |
| `serviceUnavailable(opts?)`      | 503 — usually with `retryAfter`               |
| `error(status, opts?)`           | Any from 400 to 599                           |

All error helpers accept:

| Option                     | Description                                                   |
| -------------------------- | ------------------------------------------------------------- |
| `detail`                   | Explanation of this occurrence                                |
| `instance`                 | URI of this occurrence, usually the request path              |
| `code`                     | Machine-readable business code, e.g. `"USER_NOT_FOUND"`       |
| `errors`                   | Field errors: `{ pointer, message, code? }[]`                 |
| `type`, `title`            | Problem type URI and its summary. Change them together        |
| `extensions`               | Extra top-level members, e.g. `{ balance: 30 }`               |
| `meta`                     | Extra context, under `meta`                                   |
| `retryAfter`               | Seconds or `Date` for the `Retry-After` header                |
| `headers`, `correlationId` | See [Headers](#headers) and [Correlation ID](#correlation-id) |

All of it is sent to the client: do not put internal details in it.

## Business errors

Declare the errors of your application once, so that a code always has the same status, title and type:

```ts
// lib/errors.ts
import { defineErrors } from "@nx-safe-suite/api-response";

export const errors = defineErrors(
  {
    USER_NOT_FOUND: { status: 404, title: "User not found" },
    QUOTA_EXCEEDED: { status: 403, title: "Quota exceeded" },
  },
  { typeBaseUri: "https://example.com/problems" },
);
```

Then throw them from anywhere below `withErrorHandling`, without passing a `Response` around:

```ts
throw errors.QUOTA_EXCEEDED({
  detail: "Your plan allows 10 projects.",
  extensions: { limit: 10 },
  message: "org 42 is over quota", // for logs only
});
```

```json
{
  "type": "https://example.com/problems/quota-exceeded",
  "title": "Quota exceeded",
  "status": 403,
  "detail": "Your plan allows 10 projects.",
  "code": "QUOTA_EXCEEDED",
  "limit": 10
}
```

`message` and `cause` are never sent. For one-off errors, use `new ApiError({ status, code, detail })`. Use `isApiError(error, "QUOTA_EXCEEDED")` in a `catch`.

### What `withErrorHandling` does

| Thrown                             | Response                                    |
| ---------------------------------- | ------------------------------------------- |
| `ApiError`                         | Its own status and fields                   |
| `ZodError`                         | 422 `VALIDATION_ERROR`                      |
| `Response`                         | Returned as is                              |
| Next.js `redirect()`, `notFound()` | Left to Next.js                             |
| Anything else                      | 500 `INTERNAL_ERROR` with a generic message |

```ts
export const POST = withErrorHandling(handler, {
  // Translate errors from other libraries
  mapError: (error) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
      ? errors.DUPLICATE()
      : undefined,
  // Called for every 5xx; console.error by default
  onError: (error, { correlationId }) =>
    Sentry.captureException(error, { tags: { correlationId } }),
});
```

Outside of a Route Handler, `toErrorResponse(error, options)` does the conversion alone. It logs nothing.

## Validation

| Helper                               | Reads                                       | Can also throw                                        |
| ------------------------------------ | ------------------------------------------- | ----------------------------------------------------- |
| `parseJson(req, schema)`             | The JSON body                               | 415, 413 `CONTENT_TOO_LARGE`, or 400 `MALFORMED_JSON` |
| `parseQuery(req, schema)`            | Query parameters; repeated ones as an array |                                                       |
| `parseInput(schema, value, source?)` | Any value, e.g. route params                |                                                       |

They return typed data, or throw the same error everywhere:

```json
{
  "type": "about:blank",
  "title": "Unprocessable Content",
  "status": 422,
  "detail": "One or more fields failed validation.",
  "instance": "/api/users",
  "code": "VALIDATION_ERROR",
  "errors": [
    { "pointer": "/body/email", "message": "Invalid email address", "code": "invalid_format" }
  ]
}
```

`pointer` is a JSON Pointer whose first segment says where the value comes from (`body`, `query`, `params`). At most 100 errors are listed. Pass `{ status: 400 }` as the last argument if your API uses 400 for validation.

A `ZodError` from a plain `schema.parse()` gets the same treatment, without that first segment. If you also use Zod to check data that does **not** come from the client, such as a database row, set `zodErrors: false` in `withErrorHandling`: a failure is then a 500 that reaches `onError`, instead of being blamed on the client.

`parseJson` refuses bodies over 1 MB with a 413. Change the limit with `{ maxBodyBytes }` as the last argument.

Limit the length of arrays too, with `z.array(item).max(100)`: Zod reports one problem per invalid item, and a small body can hold thousands of them. This needs Zod 4.6.6 or later to work fully, since earlier versions check every item of an array that is too long.

## Headers

`headers` accepts a plain object, a `Headers` instance or a list of pairs. Your values replace the default ones whatever their case, and repeated `Set-Cookie` entries are all kept:

```ts
return ok(user, { headers: { "Cache-Control": "private, max-age=60" } });
```

`links` can also be sent as a standard `Link` header with `linkHeader: true`.

## Correlation ID

With `forRequest` or `withErrorHandling`, responses carry an `X-Correlation-Id` header, and JSON bodies built by the helpers include the same `correlationId`. It comes from the request's `X-Correlation-Id` or `X-Request-Id`, or is generated. Use `getCorrelationId(req)` to add it to your logs.

Clients can choose this value. Malformed ones are replaced, but do not treat it as proof of anything. For browsers on another origin to read the header, list it in `Access-Control-Expose-Headers`.

## Pagination

Pass a `pagination` option to any success helper to include pagination metadata in the `meta` block.

### Offset

```ts
return ok(users, {
  pagination: {
    kind: "offset",
    page: 2,
    limit: 20,
    total: 95,
  },
  links: {
    self: "/api/users?page=2",
    prev: "/api/users?page=1",
    next: "/api/users?page=3",
  },
});
```

```json
{
  "data": [...],
  "meta": {
    "timestamp": "...",
    "pagination": {
      "kind": "offset",
      "page": 2,
      "limit": 20,
      "total": 95,
      "totalPages": 5,
      "hasNextPage": true,
      "hasPrevPage": true
    }
  },
  "links": { "self": "...", "prev": "...", "next": "..." }
}
```

`parseOffsetQuery` reads and bounds `?page=2&limit=20`, and `buildPaginationLinks` builds the links:

```ts
const { page, limit, skip } = parseOffsetQuery(req, { defaultLimit: 20, maxLimit: 100 });
const [users, total] = await Promise.all([
  db.user.findMany({ skip, take: limit, orderBy: { id: "asc" } }),
  db.user.count(),
]);
const pagination = { kind: "offset", page, limit, total } as const;
return ok(users, { pagination, links: buildPaginationLinks(req, pagination) });
```

### Cursor

Cursors stay fast on large tables, and do not skip or repeat rows when some are added or removed. Clients send back `?cursor=...` as they received it:

```ts
const query = await parseCursorQuery(req, { schema: z.object({ id: z.string() }) });
const forwards = query.direction === "next";

const rows = await db.post.findMany({
  where: query.key ? { id: { [forwards ? "gt" : "lt"]: query.key.id } } : {},
  orderBy: { id: forwards ? "asc" : "desc" },
  take: query.limit + 1, // the extra row tells whether there is another page
});

const { items, pagination } = buildCursorPage(rows, { query, getKey: ({ id }) => ({ id }) });
return ok(items, { pagination, links: buildPaginationLinks(req, pagination) });
```

```json
"pagination": {
  "kind": "cursor",
  "nextCursor": "WyJuZXh0Iix7ImlkIjoiMTIzIn1d",
  "prevCursor": null,
  "limit": 20,
  "hasNextPage": true,
  "hasPrevPage": false
}
```

The metadata also contains `cursor`, a deprecated copy of `nextCursor`.

- **The key must identify a row.** To sort by a column that is not unique, add the ID to the key, the filter and the order.
- **Cursors are encoded, not secret or signed.** That is why `schema` is required: it keeps forged content out of your query. Do not put private data in the key, and apply your access rules to the query as usual.

You can also bring your own cursors:

```ts
return ok(posts, { pagination: { kind: "cursor", nextCursor, prevCursor } });
```

## TypeScript

The helpers are fully typed. Import the envelope types to share shapes between your backend and frontend:

```ts
import { isProblemDetails } from "@nx-safe-suite/api-response";
import type { CursorPaginatedResponse } from "@nx-safe-suite/api-response";

async function fetchPosts(cursor = ""): Promise<CursorPaginatedResponse<Post>> {
  const res = await fetch(`/api/posts?cursor=${encodeURIComponent(cursor)}`);
  const body: unknown = await res.json();
  if (!res.ok) {
    throw new Error(isProblemDetails(body) ? (body.detail ?? body.title) : res.statusText);
  }
  return body as CursorPaginatedResponse<Post>;
}

const { meta } = await fetchPosts();
meta.pagination.nextCursor; // string | null
```

Use `ApiSuccessResponse<T>` for a single resource and `OffsetPaginatedResponse<T>` for offset pagination. These types describe your API, they do not check the response.

## License

MIT

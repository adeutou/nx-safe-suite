# @nx-safe-suite/api-response

## 0.4.0

### Minor Changes

- ca9b1c3: JSON bodies over 1 MB are now refused with a 413, before they are parsed. If you accept larger ones, raise the limit with `maxBodyBytes`: in `createGuard` or `withGuard` for route-guard, in the options of `parseJson` for api-response.

## 0.3.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- 1c80205: Handle errors, validation, pagination and correlation IDs consistently.

  **Added**

  - `withErrorHandling` and `toErrorResponse`: anything thrown becomes a problem response, without revealing unexpected errors.
  - Business errors: `ApiError`, `defineErrors` and `isApiError`.
  - Validation for Zod 3 and Zod 4: `parseJson`, `parseQuery`, `parseInput` and `zodIssuesToFieldErrors`.
  - Correlation ID in bodies and in the `X-Correlation-Id` header: `forRequest`, `getCorrelationId` and the `correlationId` option.
  - Cursor pagination: `parseCursorQuery`, `buildCursorPage`, `encodeCursor`, `decodeCursor`, and `nextCursor`, `prevCursor` and `limit` in the metadata.
  - `parseOffsetQuery` and `buildPaginationLinks`.
  - Types `OffsetPaginatedResponse` and `CursorPaginatedResponse`, and the `isProblemDetails` guard.
  - `methodNotAllowed`, `unsupportedMediaType` and `serviceUnavailable`.
  - Options `title`, `extensions`, `linkHeader`, and `retryAfter` on every error. `headers` accepts `Headers` and pairs.

  **Fixed**

  - A header given in another case, such as `content-type`, was added to the default one instead of replacing it.
  - Many statuses had the title "Error" instead of their standard phrase.
  - `error(401)` did not send `WWW-Authenticate`.
  - `created` crashed when `links.self` had characters that headers do not allow.
  - `data` was missing from the body when it was `undefined`.

  **Changed**

  - The title of a 422 is now "Unprocessable Content", as in RFC 9110.
  - `error` throws a `RangeError` for statuses outside 400 to 599.
  - `meta.pagination` can no longer be replaced through the `meta` option.
  - `cursor` is deprecated in favour of `nextCursor`.

## 0.1.0

### Minor Changes

- 68f5aac: Initial implementation: RFC 9457 error envelope, typed success helpers (ok, created, accepted, noContent), offset and cursor pagination metadata, HATEOAS links, and a convenience ApiResponse namespace. 27 unit tests.

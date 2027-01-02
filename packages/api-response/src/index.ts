/**
 * @nx-safe-suite/api-response
 * RFC 9457 compliant, typed API response helpers for Next.js.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { ok, created, accepted, noContent } from "./success";
export {
  error,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  unprocessable,
  tooManyRequests,
  internalServerError,
  methodNotAllowed,
  unsupportedMediaType,
  serviceUnavailable,
} from "./errors";
export {
  buildOffsetMeta,
  buildCursorMeta,
  buildPaginationMeta,
  buildCursorPage,
  buildPaginationLinks,
  decodeCursor,
  encodeCursor,
  parseCursorQuery,
  parseOffsetQuery,
} from "./pagination";
export { ApiError, defineErrors, isApiError, isProblemDetails } from "./api-error";
export { parseInput, parseJson, parseQuery, zodIssuesToFieldErrors } from "./validation";
export { forRequest, toErrorResponse, withErrorHandling } from "./handler";
export { CORRELATION_ID_HEADER, getCorrelationId } from "./headers";

export type {
  ApiSuccessResponse,
  ApiPaginatedResponse,
  OffsetPaginatedResponse,
  CursorPaginatedResponse,
  CommonOptions,
  HeadersInput,
  ApiErrorResponse,
  ApiSuccessMeta,
  ApiLinks,
  ApiFieldError,
  OffsetPaginationMeta,
  CursorPaginationMeta,
  PaginationMeta,
  OffsetPaginationOptions,
  CursorPaginationOptions,
  PaginationOptions,
  SuccessOptions,
  ErrorOptions,
} from "./types";
export type { ApiErrorInit, ErrorDefinition, ErrorCatalogue } from "./api-error";
export type {
  CursorPage,
  CursorPageOptions,
  CursorQuery,
  CursorQueryOptions,
  OffsetQuery,
  PageQueryOptions,
} from "./pagination";
export type { JsonOptions, SchemaLike, ValidationIssueLike, ValidationOptions } from "./validation";
export type { ErrorHandlingOptions, RequestResponder, ToErrorResponseOptions } from "./handler";

/**
 * Namespace-style API for those who prefer `ApiResponse.ok(...)` over
 * individual named imports.
 *
 * @example
 * import { ApiResponse } from "@nx-safe-suite/api-response";
 * return ApiResponse.ok(data);
 * return ApiResponse.notFound({ code: "USER_NOT_FOUND" });
 */
export const ApiResponse = {
  // Success
  ok,
  created,
  accepted,
  noContent,
  // Errors
  error,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  unprocessable,
  tooManyRequests,
  internalServerError,
  methodNotAllowed,
  unsupportedMediaType,
  serviceUnavailable,
} as const;

// re-export for convenience inside the namespace object
import { ok, created, accepted, noContent } from "./success";
import {
  error,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  unprocessable,
  tooManyRequests,
  internalServerError,
  methodNotAllowed,
  unsupportedMediaType,
  serviceUnavailable,
} from "./errors";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

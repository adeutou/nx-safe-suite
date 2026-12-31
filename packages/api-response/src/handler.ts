import { ApiError, isApiError } from "./api-error";
import {
  badRequest,
  conflict,
  error,
  forbidden,
  internalServerError,
  methodNotAllowed,
  notFound,
  serviceUnavailable,
  tooManyRequests,
  unauthorized,
  unprocessable,
  unsupportedMediaType,
} from "./errors";
import { applyCorrelationId, CORRELATION_ID_HEADER, getCorrelationId } from "./headers";
import { accepted, created, noContent, ok } from "./success";
import type { CommonOptions, ErrorOptions, SuccessOptions } from "./types";
import { isZodError, validationError } from "./validation";
import type { ValidationOptions } from "./validation";

export interface ToErrorResponseOptions {
  /** Default `instance` of the problem. */
  instance?: string;
  correlationId?: string;
  /**
   * Translates errors from other libraries, e.g. a unique constraint violation
   * into a 409. Return `undefined` for those it does not know.
   */
  mapError?: (error: unknown) => ApiError | undefined;
  /**
   * How to answer a `ZodError` that was not thrown by `parseInput`,
   * `parseJson` or `parseQuery`. `false` treats it as a server error: use it if
   * you also validate data that does not come from the client.
   * Defaults to a 422.
   */
  zodErrors?: ValidationOptions | false;
}

function normalize(thrown: unknown, options: ToErrorResponseOptions): ApiError {
  if (isApiError(thrown)) return thrown;
  const mapped = options.mapError?.(thrown);
  if (mapped) return mapped;
  if (options.zodErrors !== false && isZodError(thrown)) {
    return validationError(thrown.issues, undefined, options.zodErrors, thrown);
  }
  return new ApiError({
    status: 500,
    code: "INTERNAL_ERROR",
    detail: "An unexpected error occurred. Please try again later.",
    cause: thrown,
  });
}

/**
 * Turns anything thrown into a problem response. Only `ApiError`s and
 * validation errors are described to the client; the rest is a generic 500.
 * Nothing is logged: `withErrorHandling` does it for you.
 */
export function toErrorResponse(thrown: unknown, options: ToErrorResponseOptions = {}): Response {
  return normalize(thrown, options).toResponse(options);
}

/**
 * `redirect()`, `notFound()` and dynamic rendering work by throwing errors that
 * Next.js must receive.
 */
function isNextControlFlow(thrown: unknown): boolean {
  if (thrown === null || typeof thrown !== "object") return false;
  const { digest, $$typeof } = thrown as { digest?: unknown; $$typeof?: unknown };
  return (
    $$typeof === Symbol.for("react.postpone") ||
    (typeof digest === "string" &&
      /^(?:NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_TO_CLIENT_SIDE_RENDERING|HANGING_PROMISE_REJECTION)/.test(
        digest,
      ))
  );
}

export interface ErrorHandlingOptions extends Pick<
  ToErrorResponseOptions,
  "mapError" | "zodErrors"
> {
  /**
   * Called with the original error for every 5xx, whose cause is hidden from
   * the client. Defaults to `console.error`.
   */
  onError?: (error: unknown, context: { request: Request; correlationId: string }) => void;
}

function withCorrelationHeader(response: Response, correlationId: string): Response {
  if (response.headers.has(CORRELATION_ID_HEADER)) return response;
  try {
    applyCorrelationId(response.headers, correlationId);
    return response;
  } catch {
    // Immutable headers: Response.redirect() or a response from fetch().
  }
  try {
    const copy = new Response(response.body, response);
    applyCorrelationId(copy.headers, correlationId);
    return copy;
  } catch {
    return response;
  }
}

/**
 * Wraps a Route Handler so that everything it throws becomes a problem
 * response, and every response carries the correlation ID.
 *
 * @example
 * export const POST = withErrorHandling(async (req: Request) => {
 *   const input = await parseJson(req, UserSchema);
 *   return forRequest(req).created(await createUser(input));
 * });
 */
export function withErrorHandling<Req extends Request, Args extends unknown[]>(
  handler: (req: Req, ...args: Args) => Response | Promise<Response>,
  options: ErrorHandlingOptions = {},
): (req: Req, ...args: Args) => Promise<Response> {
  return async (req, ...args) => {
    const correlationId = getCorrelationId(req);
    let response: Response;
    try {
      response = await handler(req, ...args);
    } catch (thrown) {
      if (isNextControlFlow(thrown)) throw thrown;
      if (thrown instanceof Response) return withCorrelationHeader(thrown, correlationId);

      let normalized: ApiError;
      try {
        normalized = normalize(thrown, options);
      } catch {
        // A faulty `mapError` must not hide the original error.
        normalized = normalize(thrown, { zodErrors: options.zodErrors });
      }
      if (normalized.status >= 500) {
        try {
          if (options.onError) options.onError(thrown, { request: req, correlationId });
          else console.error(`[api-response] ${correlationId}`, thrown);
        } catch {
          // Neither must a faulty `onError`.
        }
      }
      response = normalized.toResponse({ correlationId, instance: instanceOf(req) });
    }
    return withCorrelationHeader(response, correlationId);
  };
}

/** The path only: a query string may hold personal data or tokens. */
function instanceOf(req: Request): string {
  return new URL(req.url, "http://localhost").pathname;
}

/**
 * The response helpers, preset with the correlation ID of a request and, for
 * errors, its path as `instance`.
 *
 * @example
 * const api = forRequest(req);
 * if (!user) return api.notFound({ code: "USER_NOT_FOUND" });
 * return api.ok(user);
 */
export function forRequest(req: Request) {
  const correlationId = getCorrelationId(req);
  const common = <T extends CommonOptions>(opts?: T) => ({ correlationId, ...opts });
  const problem = (opts?: ErrorOptions): ErrorOptions => ({
    correlationId,
    instance: instanceOf(req),
    ...opts,
  });

  return {
    correlationId,
    ok: <T>(data: T, opts?: SuccessOptions) => ok(data, common(opts)),
    created: <T>(data: T, opts?: SuccessOptions) => created(data, common(opts)),
    accepted: <T>(data: T, opts?: SuccessOptions) => accepted(data, common(opts)),
    noContent: (opts?: CommonOptions) => noContent(common(opts)),
    error: (status: number, opts?: ErrorOptions) => error(status, problem(opts)),
    badRequest: (opts?: ErrorOptions) => badRequest(problem(opts)),
    unauthorized: (opts?: ErrorOptions) => unauthorized(problem(opts)),
    forbidden: (opts?: ErrorOptions) => forbidden(problem(opts)),
    notFound: (opts?: ErrorOptions) => notFound(problem(opts)),
    conflict: (opts?: ErrorOptions) => conflict(problem(opts)),
    unprocessable: (opts?: ErrorOptions) => unprocessable(problem(opts)),
    tooManyRequests: (opts?: ErrorOptions) => tooManyRequests(problem(opts)),
    internalServerError: (opts?: ErrorOptions) => internalServerError(problem(opts)),
    methodNotAllowed: (allow: readonly string[], opts?: ErrorOptions) =>
      methodNotAllowed(allow, problem(opts)),
    unsupportedMediaType: (opts?: ErrorOptions) => unsupportedMediaType(problem(opts)),
    serviceUnavailable: (opts?: ErrorOptions) => serviceUnavailable(problem(opts)),
  };
}

export type RequestResponder = ReturnType<typeof forRequest>;

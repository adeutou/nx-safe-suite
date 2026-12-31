import { error, isErrorStatus } from "./errors";
import type { ApiErrorResponse, ErrorOptions } from "./types";

/** Shared by the ESM and CommonJS builds, unlike the class itself. */
const BRAND = Symbol.for("@nx-safe-suite/api-response/ApiError");

export interface ApiErrorInit<Code extends string = string> extends ErrorOptions {
  /** HTTP status, 400 to 599. */
  status: number;
  /** Machine-readable business code, e.g. "USER_NOT_FOUND". */
  code?: Code;
  /** Message for logs, never sent to the client. Defaults to `detail`. */
  message?: string;
  /** Underlying error, for logs, never sent to the client. */
  cause?: unknown;
}

/**
 * An error meant for the client. Throw it anywhere below `withErrorHandling`,
 * which turns it into a problem response. Everything but `message` and `cause`
 * is public.
 *
 * @example
 * throw new ApiError({ status: 409, code: "EMAIL_TAKEN", detail: "Email already in use." });
 */
export class ApiError<Code extends string = string> extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: Code | undefined;
  /** The response fields and headers. */
  readonly options: Readonly<ErrorOptions>;

  constructor(init: ApiErrorInit<Code>) {
    const { status, message, cause, ...options } = init;
    if (!isErrorStatus(status)) {
      throw new RangeError(`ApiError: ${status} is not an error status (400 to 599).`);
    }
    super(
      message ?? options.detail ?? options.title ?? options.code ?? `HTTP ${status}`,
      cause !== undefined ? { cause } : undefined,
    );
    this.status = status;
    this.code = options.code;
    this.options = options;
    Object.defineProperty(this, BRAND, { value: true });
  }

  /** `defaults` fill in what the error does not set, e.g. `instance`. */
  toResponse(defaults: Pick<ErrorOptions, "instance" | "correlationId"> = {}): Response {
    return error(this.status, {
      ...this.options,
      instance: this.options.instance ?? defaults.instance,
      correlationId: this.options.correlationId ?? defaults.correlationId,
    });
  }
}

/** Recognises an `ApiError`, optionally with a given code. */
export function isApiError<Code extends string = string>(
  value: unknown,
  code?: Code,
): value is ApiError<Code> {
  return (
    value instanceof Error &&
    (value as { [BRAND]?: unknown })[BRAND] === true &&
    (code === undefined || (value as ApiError).code === code)
  );
}

export interface ErrorDefinition {
  status: number;
  /** Summary of this kind of error, the same for every occurrence. */
  title?: string;
  /** Default explanation, which each occurrence can replace. */
  detail?: string;
  /** Problem type URI. Derived from `typeBaseUri` if omitted. */
  type?: string;
}

/** One function per code, creating the corresponding `ApiError`. */
export type ErrorCatalogue<Definitions extends Record<string, ErrorDefinition>> = {
  readonly [Code in keyof Definitions & string]: (
    occurrence?: Omit<ApiErrorInit<Code>, "status" | "code" | "title" | "type">,
  ) => ApiError<Code>;
};

export interface DefineErrorsOptions {
  /**
   * Gives each error a `type` URI: `https://example.com/problems` and
   * `USER_NOT_FOUND` make `https://example.com/problems/user-not-found`.
   */
  typeBaseUri?: string;
}

/**
 * Declares the business errors of an application in one place, so that a code
 * always has the same status, title and type.
 *
 * @example
 * export const errors = defineErrors({
 *   USER_NOT_FOUND: { status: 404, title: "User not found" },
 *   QUOTA_EXCEEDED: { status: 403, title: "Quota exceeded" },
 * }, { typeBaseUri: "https://example.com/problems" });
 *
 * throw errors.QUOTA_EXCEEDED({ detail: "10 projects at most.", extensions: { limit: 10 } });
 */
export function defineErrors<const Definitions extends Record<string, ErrorDefinition>>(
  definitions: Definitions,
  options: DefineErrorsOptions = {},
): ErrorCatalogue<Definitions> {
  const base = options.typeBaseUri?.replace(/\/+$/, "");
  const catalogue = Object.entries(definitions).map(([code, definition]) => {
    // Reported when the module loads rather than when the error occurs.
    if (!isErrorStatus(definition.status)) {
      throw new RangeError(
        `defineErrors: ${code} has the status ${definition.status}, expected 400 to 599.`,
      );
    }
    const slug = encodeURIComponent(code.toLowerCase().replace(/_/g, "-"));
    const type = definition.type ?? (base !== undefined ? `${base}/${slug}` : undefined);
    const create = (occurrence: Partial<ApiErrorInit> = {}): ApiError =>
      new ApiError({
        ...occurrence,
        status: definition.status,
        code,
        title: definition.title,
        type,
        detail: occurrence.detail ?? definition.detail,
      });
    return [code, create];
  });
  return Object.freeze(Object.fromEntries(catalogue)) as ErrorCatalogue<Definitions>;
}

/**
 * Recognises a problem body, e.g. in a front-end fetch wrapper.
 *
 * @example
 * const body: unknown = await res.json();
 * if (isProblemDetails(body) && body.code === "EMAIL_TAKEN") { ... }
 */
export function isProblemDetails(value: unknown): value is ApiErrorResponse {
  if (value === null || typeof value !== "object") return false;
  const { type, title, status } = value as Record<string, unknown>;
  return typeof type === "string" && typeof title === "string" && typeof status === "number";
}

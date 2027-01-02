import { ApiError } from "./api-error";
import type { ApiFieldError } from "./types";

/** Common ground between the issues of Zod 3 and Zod 4. */
export interface ValidationIssueLike {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
  readonly code?: string;
}

/** Satisfied by any Zod 3 or Zod 4 schema. */
export interface SchemaLike<T> {
  safeParseAsync(
    value: unknown,
  ): Promise<
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<ValidationIssueLike> } }
  >;
}

export interface ValidationOptions {
  /** `422` by default; some APIs use `400`. */
  status?: 400 | 422;
}

export interface JsonOptions extends ValidationOptions {
  /** Larger bodies are refused (413). Defaults to 1 MB; `Infinity` removes the limit. */
  maxBodyBytes?: number;
}

/** Where the invalid value comes from, first segment of the pointers. */
type Source = "body" | "query" | "params" | "headers";

/** Keeps a body with thousands of invalid items from producing a huge response. */
const MAX_FIELD_ERRORS = 100;

function toPointer(path: ReadonlyArray<PropertyKey>): string {
  return path.map((key) => `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

/**
 * Converts Zod issues to the `errors` of a problem response, 100 at most.
 *
 * @example
 * zodIssuesToFieldErrors(result.error.issues, "body");
 * // [{ pointer: "/body/email", message: "Invalid email", code: "invalid_format" }]
 */
export function zodIssuesToFieldErrors(
  issues: ReadonlyArray<ValidationIssueLike>,
  source?: Source,
): ApiFieldError[] {
  const prefix = source ? [source] : [];
  const errors: ApiFieldError[] = [];
  for (const issue of issues) {
    const { keys } = issue as { keys?: unknown };
    // Reported by Zod on the parent object: point at each unexpected key.
    const paths =
      issue.code === "unrecognized_keys" && Array.isArray(keys)
        ? keys.map((key) => [...issue.path, String(key)])
        : [issue.path];
    for (const path of paths) {
      if (errors.length === MAX_FIELD_ERRORS) return errors;
      errors.push({
        pointer: toPointer([...prefix, ...path]),
        message: paths[0] === issue.path ? issue.message : "Unexpected field.",
        ...(issue.code ? { code: issue.code } : {}),
      });
    }
  }
  return errors;
}

export function validationError(
  issues: ReadonlyArray<ValidationIssueLike>,
  source?: Source,
  options: ValidationOptions = {},
  cause?: unknown,
): ApiError<"VALIDATION_ERROR"> {
  return new ApiError({
    status: options.status ?? 422,
    code: "VALIDATION_ERROR",
    detail: "One or more fields failed validation.",
    errors: zodIssuesToFieldErrors(issues, source),
    cause,
  });
}

/** Recognises a `ZodError` from any version, without depending on Zod. */
export function isZodError(
  value: unknown,
): value is Error & { issues: ReadonlyArray<ValidationIssueLike> } {
  if (value === null || typeof value !== "object") return false;
  const { name, issues } = value as { name?: unknown; issues?: unknown };
  return (name === "ZodError" || name === "$ZodError") && Array.isArray(issues);
}

/**
 * Validates client input, e.g. route params.
 *
 * @throws ApiError 422 `VALIDATION_ERROR` listing the invalid fields.
 *
 * @example
 * const { id } = await parseInput(z.object({ id: z.uuid() }), await params, "params");
 */
export async function parseInput<T>(
  schema: SchemaLike<T>,
  value: unknown,
  source?: Source,
  options?: ValidationOptions,
): Promise<T> {
  const result = await schema.safeParseAsync(value);
  if (result.success) return result.data;
  throw validationError(result.error.issues, source, options, result.error);
}

/** Returns undefined as soon as the body exceeds the limit, without reading the rest. */
async function readText(req: Request, maxBytes: number): Promise<string | undefined> {
  // Without this, a body already read would look empty.
  if (req.bodyUsed) throw new TypeError("The request body was already read.");
  if (Number(req.headers.get("content-length")) > maxBytes) return undefined;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Reads and validates a JSON body.
 *
 * @throws ApiError 415 if the body is not declared as JSON, 413 if it is larger
 * than `maxBodyBytes`, 400 `MALFORMED_JSON` if it cannot be parsed, 422 `VALIDATION_ERROR` if it does not
 * match the schema.
 */
export async function parseJson<T>(
  req: Request,
  schema: SchemaLike<T>,
  options: JsonOptions = {},
): Promise<T> {
  const { maxBodyBytes = 1024 * 1024 } = options;
  // NaN, e.g. from a missing environment variable, would silently remove the limit.
  if (!(maxBodyBytes >= 0)) throw new TypeError("`maxBodyBytes` must be a positive number.");
  const mediaType = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!/^application\/(?:[\w.!#$&^-]+\+)?json$/.test(mediaType)) {
    throw new ApiError({
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      detail: "The request body must be sent as application/json.",
    });
  }
  // Apart from parsing: a body already read is a bug, not a client error.
  const text = await readText(req, maxBodyBytes);
  if (text === undefined) {
    throw new ApiError({
      status: 413,
      code: "CONTENT_TOO_LARGE",
      detail: "The request body is too large.",
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (cause) {
    throw new ApiError({
      status: 400,
      code: "MALFORMED_JSON",
      detail: "The request body is not valid JSON.",
      cause,
    });
  }
  return parseInput(schema, body, "body", options);
}

export function searchParamsOf(source: Request | URL | URLSearchParams | string): URLSearchParams {
  if (source instanceof URLSearchParams) return source;
  if (source instanceof URL) return source.searchParams;
  return new URL(typeof source === "string" ? source : source.url, "http://localhost").searchParams;
}

/**
 * Validates query parameters. A repeated parameter becomes an array; every
 * value is a string, so use `z.coerce` for numbers.
 *
 * @throws ApiError 422 `VALIDATION_ERROR` listing the invalid parameters.
 */
export async function parseQuery<T>(
  source: Request | URL | URLSearchParams | string,
  schema: SchemaLike<T>,
  options?: ValidationOptions,
): Promise<T> {
  const values = new Map<string, string[]>();
  searchParamsOf(source).forEach((value, name) => {
    values.set(name, [...(values.get(name) ?? []), value]);
  });
  const query = Object.fromEntries(
    Array.from(values, ([name, all]) => [name, all.length > 1 ? all : all[0]]),
  );
  return parseInput(schema, query, "query", options);
}

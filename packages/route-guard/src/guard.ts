import { type ZodTypeAny, z } from "zod";
import {
  ConflictError,
  ForbiddenError,
  GuardError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from "./errors";
import { extractBearerToken, verifyJwt } from "./jwt";
import { getDefaultLockStore } from "./lock";
import { defaultKeyFrom, getDefaultStore, parseWindow } from "./rate-limit";
import {
  assertPermissionRequirement,
  assertRolePermissions,
  checkPermissions,
  checkRoles,
} from "./rbac";
import type {
  AccessOptions,
  ActionContext,
  ActionGuardOptions,
  GlobalGuardOptions,
  GuardContext,
  GuardUser,
  RouteGuardOptions,
  ValidationIssue,
} from "./types";

// ---------------------------------------------------------------------------
// Default error responses (RFC 9457 via inline JSON — no circular dep on
// api-response since the consumer may or may not use that package)
// ---------------------------------------------------------------------------

function problemJson(
  status: number,
  title: string,
  detail?: string,
  extra?: object,
  headers?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ type: "about:blank", title, status, ...(detail ? { detail } : {}), ...extra }),
    { status, headers: { "Content-Type": "application/problem+json", ...headers } },
  );
}

const TITLES: Record<number, string> = {
  400: "Bad Request",
  409: "Conflict",
  413: "Content Too Large",
  415: "Unsupported Media Type",
};

// ---------------------------------------------------------------------------
// Input parsing and validation
// ---------------------------------------------------------------------------

/** Keeps a body with thousands of invalid items from producing a huge response. */
const MAX_ISSUES = 100;

/** The same as the default of Next.js for Server Actions. */
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

async function collectIssues(
  schema: ZodTypeAny | undefined,
  data: unknown,
  prefix: string,
  issues: ValidationIssue[],
): Promise<unknown> {
  if (!schema) return data;
  const result = await schema.safeParseAsync(data);
  if (result.success) return result.data;

  for (const issue of result.error.issues) {
    if (issues.length === MAX_ISSUES) break;
    issues.push({ pointer: `/${[prefix, ...issue.path].join("/")}`, message: issue.message });
  }
  return undefined;
}

/**
 * Repeated keys become arrays, so `?id=1&id=2` can't slip one value past a
 * scalar schema while another layer reads the other one.
 */
function entriesToObject<T>(entries: Iterable<[string, T]>): Record<string, T | T[]> {
  const grouped = new Map<string, T[]>();
  for (const [key, value] of entries) {
    const values = grouped.get(key);
    if (values) values.push(value);
    else grouped.set(key, [value]);
  }
  return Object.fromEntries(
    Array.from(grouped, ([key, values]) => [key, values.length === 1 ? values[0]! : values]),
  );
}

function assertMaxBodyBytes(value: number | undefined): void {
  // NaN, e.g. from a missing environment variable, would silently remove the limit.
  if (value !== undefined && !(value >= 0)) {
    throw new Error("route-guard: `maxBodyBytes` must be a positive number.");
  }
}

/** Returns undefined as soon as the body exceeds the limit, without reading the rest. */
async function readText(req: Request, maxBytes: number): Promise<string | undefined> {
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

async function readJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;

  const contentType = req.headers.get("content-type");
  if (!contentType) return undefined; // the schema decides whether a body is optional

  const mediaType = contentType.split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json" && !/^application\/[\w.-]+\+json$/.test(mediaType)) {
    throw new GuardError("Request body must be JSON.", 415, "UNSUPPORTED_MEDIA_TYPE");
  }
  let text: string | undefined;
  let body: unknown;
  try {
    text = await readText(req, maxBytes);
    if (text !== undefined) body = JSON.parse(text);
  } catch {
    throw new GuardError("Request body is not valid JSON.", 400, "BAD_REQUEST");
  }
  if (text === undefined) {
    throw new GuardError("Request body is too large.", 413, "CONTENT_TOO_LARGE");
  }
  return body;
}

// ---------------------------------------------------------------------------
// createGuard
// ---------------------------------------------------------------------------

/**
 * Creates a configured guard factory.
 *
 * @example
 * ```ts
 * const guard = createGuard({
 *   jwt: { secret: env.JWT_SECRET },
 *   rateLimit: { max: 100, window: "1m" },
 *   rolePermissions: { editor: ["posts:*"] },
 * });
 *
 * export const POST = guard.withGuard(
 *   { permissions: ["posts:create"], body: z.object({ name: z.string() }) },
 *   async (req, { user, body }) => {
 *     return Response.json({ created: body.name, by: user.id });
 *   },
 * );
 * ```
 */
export function createGuard(globalOpts: GlobalGuardOptions = {}) {
  assertMaxBodyBytes(globalOpts.maxBodyBytes);
  if (globalOpts.rolePermissions) assertRolePermissions(globalOpts.rolePermissions);

  /** Fail when the route is defined rather than silently skip a check. */
  function assertAccessOptions(opts: AccessOptions<never>): void {
    if (opts.auth === false && (opts.roles || opts.permissions || opts.policy)) {
      throw new Error(
        "route-guard: `roles`, `permissions` and `policy` require authentication; " +
          "remove `auth: false`.",
      );
    }
    if (opts.permissions) assertPermissionRequirement(opts.permissions);
  }

  async function enforceRateLimit(req: Request, opts: AccessOptions<never>): Promise<void> {
    if (opts.rateLimit === false) return;
    const limit = opts.rateLimit ?? globalOpts.rateLimit;
    if (!limit) return;

    const store = limit.store ?? globalOpts.rateLimit?.store ?? getDefaultStore();
    const windowMs = parseWindow(limit.window);
    const keyFn = limit.keyFrom ?? globalOpts.rateLimit?.keyFrom ?? defaultKeyFrom;
    // Scoped, so that a strict limit and a lax one never share a counter.
    const scope = limit.name ?? `${limit.max}/${windowMs}`;
    const key = `${scope}:${await keyFn(req)}`;

    let result;
    try {
      result = await store.check(key, limit.max, windowMs);
    } catch (error) {
      if (limit.failOpen) return;
      throw error;
    }
    if (!result.allowed) throw new RateLimitError(result.resetAt, result.remaining);
  }

  async function authenticate(req: Request): Promise<GuardUser> {
    if (globalOpts.getUserFromRequest) {
      const user = await globalOpts.getUserFromRequest(req);
      if (!user) throw new UnauthorizedError("Could not resolve user from request.");
      return user;
    }
    if (globalOpts.jwt) {
      const token = extractBearerToken(req);
      if (!token) throw new UnauthorizedError("Missing Bearer token.");
      return verifyJwt(token, globalOpts.jwt);
    }
    throw new Error(
      "createGuard: auth is required but neither `jwt` nor `getUserFromRequest` is configured.",
    );
  }

  // ---------------------------------------------------------------------------
  // Core pipeline — shared between withGuard and withAction.
  // Cheap checks come first: input is only read once the caller is authorized.
  // Throws a GuardError as soon as a step denies access.
  // ---------------------------------------------------------------------------
  async function authorize<TContext extends { user: GuardUser }>(
    req: Request,
    opts: AccessOptions<TContext & { req: Request }>,
    loadContext: (user: GuardUser) => Promise<TContext>,
  ): Promise<{ ctx: TContext; release: () => Promise<void> }> {
    // 1. Rate limiting
    await enforceRateLimit(req, opts);

    // 2. Authentication
    const user = opts.auth === false ? null : await authenticate(req);

    // 3. Roles and permissions
    if (user) {
      if (opts.roles) await checkRoles(user, opts.roles);
      if (opts.permissions) checkPermissions(user, opts.permissions, globalOpts.rolePermissions);
    }

    // 4. Input validation
    const ctx = await loadContext(user as GuardUser);
    const ruleCtx = { ...ctx, req };

    // 5. Attribute-based rules
    const policies = opts.policy ? [opts.policy].flat() : [];
    for (const policy of policies) {
      if ((await policy(ruleCtx)) !== true) {
        throw new ForbiddenError(`User "${ctx.user.id}" was denied by a policy.`);
      }
    }

    // 6. Concurrency lock
    if (!opts.concurrency) return { ctx, release: async () => {} };

    const store = opts.concurrency.store ?? globalOpts.lockStore ?? getDefaultLockStore();
    const key = await opts.concurrency.key(ruleCtx);
    const token = crypto.randomUUID();
    const ttlMs = parseWindow(opts.concurrency.ttl ?? "30s");
    if (!(await store.acquire(key, token, ttlMs))) throw new ConflictError();

    return {
      ctx,
      release: async () => {
        try {
          await store.release(key, token);
        } catch {
          // The work is done: don't turn its result into an error. The TTL frees the lock.
        }
      },
    };
  }

  async function toResponse(error: GuardError, req: Request): Promise<Response> {
    if (error instanceof RateLimitError) {
      const { resetAt, remaining } = error;
      if (globalOpts.onRateLimited) {
        return globalOpts.onRateLimited({ allowed: false, remaining, resetAt }, req);
      }
      const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      return problemJson(429, "Too Many Requests", undefined, undefined, {
        "Retry-After": String(retryAfter),
      });
    }
    if (error instanceof UnauthorizedError) {
      return globalOpts.onUnauthorized
        ? globalOpts.onUnauthorized(error.message, req)
        : problemJson(401, "Unauthorized", error.message);
    }
    if (error instanceof ForbiddenError) {
      // The precise reason (user id, required roles) is for the hook, not the client.
      return globalOpts.onForbidden
        ? globalOpts.onForbidden(error.message, req)
        : problemJson(403, "Forbidden", "Insufficient permissions.");
    }
    if (error instanceof ValidationError) {
      return globalOpts.onValidationError
        ? globalOpts.onValidationError(error.issues, req)
        : problemJson(422, "Unprocessable Entity", error.message, { errors: error.issues });
    }
    return problemJson(error.statusCode, TITLES[error.statusCode] ?? error.name, error.message, {
      code: error.code,
    });
  }

  // ---------------------------------------------------------------------------
  // withGuard — wraps Next.js Route Handlers
  // ---------------------------------------------------------------------------
  function withGuard<
    TBody extends ZodTypeAny = ZodTypeAny,
    TQuery extends ZodTypeAny = ZodTypeAny,
    TParams extends ZodTypeAny = ZodTypeAny,
  >(
    routeOpts: RouteGuardOptions<TBody, TQuery, TParams>,
    handler: (
      req: Request,
      ctx: GuardContext<z.infer<TBody>, z.infer<TQuery>, z.infer<TParams>>,
      nextParams?: unknown,
    ) => Response | Promise<Response>,
  ) {
    type Context = GuardContext<z.infer<TBody>, z.infer<TQuery>, z.infer<TParams>>;
    assertAccessOptions(routeOpts);
    assertMaxBodyBytes(routeOpts.maxBodyBytes);
    const maxBodyBytes =
      routeOpts.maxBodyBytes ?? globalOpts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    async function loadContext(
      req: Request,
      nextParams: unknown,
      user: GuardUser,
    ): Promise<Context> {
      const rawBody = routeOpts.body ? await readJsonBody(req, maxBodyBytes) : undefined;
      const rawQuery = entriesToObject(new URL(req.url).searchParams);
      // `params` is a Promise since Next.js 15, a plain object before.
      const rawParams =
        nextParams && typeof nextParams === "object" && "params" in nextParams
          ? await nextParams.params
          : {};

      const issues: ValidationIssue[] = [];
      const body = await collectIssues(routeOpts.body, rawBody, "body", issues);
      const query = await collectIssues(routeOpts.query, rawQuery, "query", issues);
      const params = await collectIssues(routeOpts.params, rawParams, "params", issues);
      if (issues.length > 0) throw new ValidationError(issues);

      return { user, body, query, params } as Context;
    }

    return async function guardedRoute(req: Request, nextParams?: unknown): Promise<Response> {
      let access;
      try {
        access = await authorize<Context>(req, routeOpts, (user) =>
          loadContext(req, nextParams, user),
        );
      } catch (error) {
        if (error instanceof GuardError) return toResponse(error, req);
        throw error;
      }

      try {
        return await handler(req, access.ctx, nextParams);
      } catch (error) {
        if (error instanceof GuardError) {
          return problemJson(error.statusCode, error.name, error.message, { code: error.code });
        }
        throw error;
      } finally {
        await access.release();
      }
    };
  }

  // ---------------------------------------------------------------------------
  // withAction — wraps Next.js Server Actions
  // ---------------------------------------------------------------------------

  /**
   * Wraps a Server Action. With an `input` schema, the argument (an object or
   * FormData) is validated before the action runs. Denied calls throw a typed
   * GuardError, since actions can't return a Response.
   */
  function withAction<TSchema extends ZodTypeAny, TOutput = unknown>(
    actionOpts: ActionGuardOptions<z.infer<TSchema>> & { input: TSchema },
    action: (ctx: ActionContext<z.infer<TSchema>>) => TOutput | Promise<TOutput>,
  ): (input: z.input<TSchema> | FormData) => Promise<TOutput>;
  /** Without a schema, `input` is passed through **unvalidated**. */
  function withAction<TInput = unknown, TOutput = unknown>(
    actionOpts: ActionGuardOptions<TInput> & { input?: undefined },
    action: (ctx: ActionContext<TInput>) => TOutput | Promise<TOutput>,
  ): (input: TInput) => Promise<TOutput>;
  function withAction(
    actionOpts: ActionGuardOptions<any> & { input?: ZodTypeAny },
    action: (ctx: ActionContext<any>) => unknown,
  ) {
    assertAccessOptions(actionOpts);

    async function loadContext(user: GuardUser, rawInput: unknown): Promise<ActionContext> {
      if (!actionOpts.input) return { user, input: rawInput };

      let data = rawInput;
      if (rawInput instanceof FormData) {
        // React adds internal $ACTION_* fields, which strict schemas would reject.
        const entries = Array.from(rawInput).filter(([key]) => !key.startsWith("$ACTION_"));
        data = entriesToObject(entries);
      }
      const issues: ValidationIssue[] = [];
      const input = await collectIssues(actionOpts.input, data, "input", issues);
      if (issues.length > 0) throw new ValidationError(issues);
      return { user, input };
    }

    return async function guardedAction(input: unknown): Promise<unknown> {
      // Server Actions don't receive a Request; build one from the real headers
      // so rate limiting and authentication see the actual caller.
      const headers = new Headers(await globalOpts.actionHeaders?.());
      const req = new Request("https://internal/action", { method: "POST", headers });

      const { ctx, release } = await authorize<ActionContext<any>>(req, actionOpts, (user) =>
        loadContext(user, input),
      );
      try {
        return await action(ctx);
      } finally {
        await release();
      }
    };
  }

  return { withGuard, withAction };
}

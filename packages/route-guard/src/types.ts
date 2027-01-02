import type { ZodTypeAny, z } from "zod";

// ---------------------------------------------------------------------------
// User / Auth context
// ---------------------------------------------------------------------------

/**
 * The authenticated user object made available inside a guarded handler.
 * Extend this interface via module augmentation if you need custom fields:
 *
 * ```ts
 * declare module "@nx-safe-suite/route-guard" {
 *   interface GuardUser {
 *     organizationId: string;
 *   }
 * }
 * ```
 */
export interface GuardUser {
  /** Unique identifier (sub claim from JWT, or returned by getUserFromRequest). */
  id: string;
  /** Roles used for RBAC checks. */
  roles: string[];
  /** Granular permissions granted directly to the user, e.g. "posts:write". */
  permissions?: string[];
  /** Raw JWT payload — available when using JWT mode. */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/** A `resource:action` pair. Grants (not requirements) may use `*`. */
export type Permission = `${string}:${string}`;

/** An array requires every permission; use `any` to require at least one. */
export type PermissionRequirement =
  | Permission[]
  | { all: Permission[]; any?: Permission[] }
  | { all?: Permission[]; any: Permission[] };

// ---------------------------------------------------------------------------
// Attribute-based rules and concurrency
// ---------------------------------------------------------------------------

/**
 * Attribute-based rule. Runs after validation, so it can safely compare the
 * user with validated input. Access is granted only if it returns `true`.
 */
export type Policy<TContext> = (context: TContext) => boolean | Promise<boolean>;

/** Mutual-exclusion lock backend. */
export interface LockStore {
  /** Atomically take the lock; resolves to false if someone else holds it. */
  acquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Release the lock only if `token` still owns it. */
  release(key: string, token: string): Promise<void>;
}

export interface ConcurrencyOptions<TContext> {
  /** What must not run twice at once, e.g. `({ params }) => \`order:${params.id}\``. */
  key: (context: TContext) => string | Promise<string>;
  /**
   * Safety expiry in case the process dies. Must exceed the handler's longest
   * run: past it, another request may enter. Defaults to "30s".
   */
  ttl?: number | string;
  /** Overrides the global `lockStore`. */
  store?: LockStore;
}

// ---------------------------------------------------------------------------
// Rate limiter interface
// ---------------------------------------------------------------------------

export interface RateLimitResult {
  allowed: boolean;
  /** Remaining requests in the current window. */
  remaining: number;
  /** Epoch ms when the window resets. */
  resetAt: number;
}

/**
 * Pluggable rate limiter interface.
 * The built-in LRU implementation is used by default; swap it for
 * Upstash, Redis, or any other backend by passing a custom implementation
 * to `createGuard({ rateLimit: { store: myStore } })`.
 */
export interface RateLimiterStore {
  check(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

// ---------------------------------------------------------------------------
// Guard options (passed to createGuard)
// ---------------------------------------------------------------------------

export interface JwtOptions {
  /** JWT secret (HS*), or public key (RS256/ES256…) as a PEM/SPKI string. */
  secret: string | Uint8Array;
  /** Expected algorithm. Defaults to "HS256". */
  algorithm?: string;
  /** Expected audience claim. */
  audience?: string;
  /** Expected issuer claim. */
  issuer?: string;
}

export interface RateLimitOptions {
  /** Maximum number of requests per window. */
  max: number;
  /**
   * Window duration. Accepts a number (ms) or a human-readable string
   * like "1m", "15m", "1h".
   */
  window: number | string;
  /**
   * How to derive the rate-limit key from a request.
   * Defaults to the client IP (x-forwarded-for → x-real-ip → "unknown"),
   * which is only safe if your platform overwrites x-forwarded-for.
   * Otherwise see `clientIpKey`.
   */
  keyFrom?: (req: Request) => string | Promise<string>;
  /** Custom store — defaults to the global rate limit's store, then the built-in LRU. */
  store?: RateLimiterStore;
  /**
   * Isolates this limit's counters. By default, limits with the same `max`
   * and `window` share a counter per client.
   */
  name?: string;
  /**
   * Let requests through when the store fails. Defaults to false: the store
   * error propagates and the handler does not run.
   */
  failOpen?: boolean;
}

export interface GlobalGuardOptions {
  /** JWT configuration — required for JWT-based auth. */
  jwt?: JwtOptions;
  /**
   * Override how the current user is resolved from a request.
   * When provided, JWT verification is skipped and this function
   * is called instead. Return null/undefined to signal unauthenticated.
   */
  getUserFromRequest?: (req: Request) => GuardUser | null | Promise<GuardUser | null>;
  /** Permissions granted by each role, e.g. `{ editor: ["posts:*"] }`. */
  rolePermissions?: Record<string, Permission[]>;
  /** Lock backend for `concurrency`. Defaults to in-memory (single instance). */
  lockStore?: LockStore;
  /**
   * Provides the incoming headers to Server Actions — pass `headers` from
   * "next/headers". Without it, actions see no headers, so JWT auth is always
   * rejected and IP-based rate limits share one bucket.
   */
  actionHeaders?: () => HeadersInit | Promise<HeadersInit>;
  /**
   * Larger JSON bodies are refused (413). Only bodies read for a `body` schema
   * count. Defaults to 1 MB; `Infinity` removes the limit.
   */
  maxBodyBytes?: number;
  /** Default rate-limit applied to every guarded route. */
  rateLimit?: RateLimitOptions;
  /**
   * Called when authentication fails (401).
   * Return a custom Response to override the default RFC 9457 body.
   */
  onUnauthorized?: (reason: string, req: Request) => Response | Promise<Response>;
  /**
   * Called when authorization fails (403).
   */
  onForbidden?: (reason: string, req: Request) => Response | Promise<Response>;
  /**
   * Called when rate limit is exceeded (429).
   */
  onRateLimited?: (result: RateLimitResult, req: Request) => Response | Promise<Response>;
  /**
   * Called when schema validation fails (422).
   */
  onValidationError?: (errors: ValidationIssue[], req: Request) => Response | Promise<Response>;
}

// ---------------------------------------------------------------------------
// Per-route options (passed to withGuard / withAction)
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  pointer: string;
  message: string;
}

/** Options shared by Route Handlers and Server Actions. */
export interface AccessOptions<TContext> {
  /**
   * Required roles. Pass an array of strings (any match grants access),
   * or a function for dynamic/attribute-based checks.
   */
  roles?: string[] | ((user: GuardUser) => boolean | Promise<boolean>);
  /** Required granular permissions. An array requires all of them. */
  permissions?: PermissionRequirement;
  /** Attribute-based rule(s); every one must return true. */
  policy?: Policy<TContext> | Policy<TContext>[];
  /** Reject (409) executions that overlap on the same key. */
  concurrency?: ConcurrencyOptions<TContext>;
  /**
   * Whether authentication is required. Defaults to true. Cannot be false
   * together with `roles`, `permissions` or `policy`.
   */
  auth?: boolean;
  /** Route-level rate limit — overrides the global default. */
  rateLimit?: RateLimitOptions | false;
}

export interface RouteGuardOptions<
  TBody extends ZodTypeAny = ZodTypeAny,
  TQuery extends ZodTypeAny = ZodTypeAny,
  TParams extends ZodTypeAny = ZodTypeAny,
> extends AccessOptions<
  GuardContext<z.infer<TBody>, z.infer<TQuery>, z.infer<TParams>> & { req: Request }
> {
  /** Zod schema to validate the request body. */
  body?: TBody;
  /** Replaces the `maxBodyBytes` of `createGuard` for this route. */
  maxBodyBytes?: number;
  /** Zod schema to validate the query string. */
  query?: TQuery;
  /** Zod schema to validate route params. */
  params?: TParams;
}

/** Context received by a Server Action and its rules. */
export interface ActionContext<TInput = unknown> {
  user: GuardUser;
  input: TInput;
}

export interface ActionGuardOptions<TInput = unknown> extends AccessOptions<
  ActionContext<TInput> & { req: Request }
> {}

// ---------------------------------------------------------------------------
// Handler context
// ---------------------------------------------------------------------------

/**
 * The context object injected into guarded handlers.
 * `user` is only present when `auth: true` (the default).
 */
export interface GuardContext<TBody = unknown, TQuery = unknown, TParams = unknown> {
  /** Authenticated user — present when auth is required. */
  user: GuardUser;
  /** Validated and typed request body. */
  body: TBody;
  /** Validated and typed query string. */
  query: TQuery;
  /** Validated and typed route params. */
  params: TParams;
}

/**
 * Guarded handler function signature (Route Handlers).
 */
export type GuardedHandler<TBody = unknown, TQuery = unknown, TParams = unknown> = (
  req: Request,
  ctx: GuardContext<TBody, TQuery, TParams>,
  nextParams?: unknown,
) => Response | Promise<Response>;

/**
 * Guarded Server Action function signature.
 * Server Actions don't receive a Request; use FormData or plain args.
 */
export type GuardedAction<TInput = unknown, TOutput = unknown> = (
  ctx: Omit<GuardContext, "body" | "query" | "params"> & { input: TInput },
) => TOutput | Promise<TOutput>;

// ---------------------------------------------------------------------------
// Inferred types for consumers
// ---------------------------------------------------------------------------

export type InferBody<T extends ZodTypeAny> = z.infer<T>;
export type InferQuery<T extends ZodTypeAny> = z.infer<T>;
export type InferParams<T extends ZodTypeAny> = z.infer<T>;

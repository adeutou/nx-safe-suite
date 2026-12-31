/**
 * @nx-safe-suite/route-guard
 * Declarative RBAC, rate-limiting and schema validation middleware
 * for Next.js API Routes and Server Actions.
 *
 * @packageDocumentation
 */

export { createGuard } from "./guard";
export { LruRateLimiterStore, parseWindow, defaultKeyFrom, clientIpKey } from "./rate-limit";
export { MemoryLockStore } from "./lock";
export { RedisRateLimiterStore, RedisLockStore, fromIoredis, fromNodeRedis } from "./redis";
export { matchesPermission } from "./rbac";
export {
  GuardError,
  UnauthorizedError,
  ForbiddenError,
  RateLimitError,
  ConflictError,
  ValidationError,
} from "./errors";

export type {
  GuardUser,
  GuardContext,
  GlobalGuardOptions,
  RouteGuardOptions,
  ActionGuardOptions,
  ActionContext,
  AccessOptions,
  Permission,
  PermissionRequirement,
  Policy,
  ConcurrencyOptions,
  LockStore,
  RateLimiterStore,
  RateLimitResult,
  RateLimitOptions,
  JwtOptions,
  ValidationIssue,
  GuardedHandler,
  GuardedAction,
  InferBody,
  InferQuery,
  InferParams,
} from "./types";

export type { RedisScriptClient } from "./redis";

export const VERSION = "0.1.0";

import type { GuardUser, Permission, PermissionRequirement } from "./types";
import { ForbiddenError } from "./errors";

/**
 * Roles as a real array. A resolver returning `roles: "superadmin"` must not
 * match "admin" through String.prototype.includes.
 */
function rolesOf(user: GuardUser): string[] {
  return Array.isArray(user.roles) ? user.roles : [];
}

/**
 * Checks whether the given user satisfies the roles requirement.
 * - Array: the user must have at least one of the listed roles.
 * - Function: called with the user; must return true to grant access.
 *
 * Throws a ForbiddenError if access is denied.
 */
export async function checkRoles(
  user: GuardUser,
  roles: string[] | ((user: GuardUser) => boolean | Promise<boolean>),
): Promise<void> {
  if (typeof roles === "function") {
    const granted = await roles(user);
    if (granted !== true) {
      throw new ForbiddenError(`User "${user.id}" does not meet the required permission criteria.`);
    }
    return;
  }

  const userRoles = rolesOf(user);
  const hasRole = roles.some((role) => userRoles.includes(role));
  if (!hasRole) {
    throw new ForbiddenError(
      `User "${user.id}" requires one of the following roles: ${roles.join(", ")}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Granular permissions — "resource:action"
// ---------------------------------------------------------------------------

const SEGMENT = "[A-Za-z0-9_.-]+";
const REQUIRED_PERMISSION = new RegExp(`^${SEGMENT}:${SEGMENT}$`);
const GRANTED_PERMISSION = new RegExp(`^(?:\\*|${SEGMENT}):(?:\\*|${SEGMENT})$`);

/**
 * Whether a granted permission covers a required one. Matching is exact and
 * case-sensitive; only the grant may use `*`, as a whole segment
 * (`posts:*`, `*:read`, `*:*`). Malformed values never match.
 */
export function matchesPermission(granted: string, required: string): boolean {
  if (typeof granted !== "string" || !GRANTED_PERMISSION.test(granted)) return false;
  if (typeof required !== "string" || !REQUIRED_PERMISSION.test(required)) return false;

  const [grantedResource, grantedAction] = granted.split(":");
  const [resource, action] = required.split(":");
  return (
    (grantedResource === "*" || grantedResource === resource) &&
    (grantedAction === "*" || grantedAction === action)
  );
}

/** Rejects typos and ambiguous requirements when the guard is defined. */
export function assertPermissionRequirement(requirement: PermissionRequirement): void {
  const lists = Array.isArray(requirement)
    ? [requirement]
    : [requirement.all, requirement.any].filter((l): l is Permission[] => l !== undefined);

  if (lists.length === 0 || lists.some((list) => list.length === 0)) {
    throw new Error("route-guard: `permissions` must list at least one permission.");
  }
  for (const permission of lists.flat()) {
    if (!REQUIRED_PERMISSION.test(permission)) {
      throw new Error(
        `route-guard: invalid required permission "${permission}". ` +
          'Expected "resource:action" without wildcards.',
      );
    }
  }
}

/** Rejects malformed grants in the role → permissions map. */
export function assertRolePermissions(map: Record<string, Permission[]>): void {
  for (const [role, permissions] of Object.entries(map)) {
    for (const permission of permissions) {
      if (!GRANTED_PERMISSION.test(permission)) {
        throw new Error(
          `route-guard: invalid permission "${permission}" for role "${role}". ` +
            'Expected "resource:action"; either part may be "*".',
        );
      }
    }
  }
}

/**
 * Checks granular permissions against the user's own `permissions` plus those
 * granted by their roles. An array requires every permission.
 *
 * Throws a ForbiddenError if access is denied.
 */
export function checkPermissions(
  user: GuardUser,
  requirement: PermissionRequirement,
  rolePermissions: Record<string, Permission[]> = {},
): void {
  const granted: string[] = Array.isArray(user.permissions) ? [...user.permissions] : [];
  for (const role of rolesOf(user)) {
    // Own properties only: a role named "constructor" must not hit the prototype.
    if (Object.prototype.hasOwnProperty.call(rolePermissions, role)) {
      granted.push(...rolePermissions[role]!);
    }
  }

  const has = (required: string) => granted.some((g) => matchesPermission(g, required));
  const { all, any } = Array.isArray(requirement)
    ? { all: requirement, any: undefined }
    : requirement;

  const missing = all?.filter((permission) => !has(permission)) ?? [];
  if (missing.length > 0) {
    throw new ForbiddenError(`User "${user.id}" is missing permissions: ${missing.join(", ")}.`);
  }
  if (any && !any.some(has)) {
    throw new ForbiddenError(
      `User "${user.id}" requires one of the following permissions: ${any.join(", ")}.`,
    );
  }
}

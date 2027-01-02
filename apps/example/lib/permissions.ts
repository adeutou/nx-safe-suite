import { matchesPermission } from "@nx-safe-suite/route-guard";
import type { Permission } from "@nx-safe-suite/route-guard";

export const rolePermissions: Record<string, Permission[]> = {
  owner: ["projects:*", "audit:read"],
  admin: ["projects:*", "audit:read"],
  member: ["projects:read", "projects:create", "projects:update"],
};

/** To show or hide parts of a page. Routes and actions are protected by `guard`. */
export function can(user: { roles: string[] }, permission: Permission): boolean {
  return user.roles.some((role) =>
    rolePermissions[role]?.some((granted) => matchesPermission(granted, permission)),
  );
}

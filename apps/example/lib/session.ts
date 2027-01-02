import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { betterAuth, createAuth } from "@nx-safe-suite/auth";
import { auth } from "./auth";
import { db } from "./db";

export const { getUser, getActor } = createAuth({
  provider: betterAuth(auth),
  headers,
  cache,
  // Roles belong to one organization: read those of the active one at each request, so
  // that removing a member or changing a role takes effect at once.
  mapUser: async (user) => {
    const { rows } = await db.query(
      `select role from member where "userId" = $1 and "organizationId" = $2`,
      [user.id, user.organizationId ?? null],
    );
    const role: string | undefined = rows[0]?.role;
    return role
      ? { ...user, roles: role.split(",") }
      : { ...user, roles: [], organizationId: undefined };
  },
});

/** For pages: visitors go to the sign-in page. */
export async function requirePageUser() {
  return (await getUser()) ?? redirect("/login");
}

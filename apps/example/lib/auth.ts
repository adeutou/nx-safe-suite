import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { organization } from "better-auth/plugins";
import { db } from "./db";
import { env } from "./env";

/**
 * Better Auth signs users in and keeps their sessions. Its HTTP routes are not
 * mounted: Server Actions call `auth.api`, so nothing else is reachable.
 */
export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  database: { dialect: db.dialect, type: "postgres" },
  emailAndPassword: { enabled: true, disableSignUp: true },
  databaseHooks: {
    session: {
      create: {
        // Users start in the first organization they joined.
        before: async (session) => {
          const { rows } = await db.query(
            `select "organizationId" from member where "userId" = $1 order by "createdAt" limit 1`,
            [session.userId],
          );
          return { data: { ...session, activeOrganizationId: rows[0]?.organizationId } };
        },
      },
    },
  },
  plugins: [organization(), nextCookies()],
});

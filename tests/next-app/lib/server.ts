import { cache as reactCache } from "react";
import { headers } from "next/headers";
import { z } from "zod";
import { auditContextFromHeaders, createAuditLog } from "@nx-safe-suite/audit-log";
import type { AuditEntry } from "@nx-safe-suite/audit-log";
import { createAuth } from "@nx-safe-suite/auth";
import { jwt } from "@nx-safe-suite/auth/jwt";
import { createEnv } from "@nx-safe-suite/env";
import { createJobs, defineJob, MemoryJobStore } from "@nx-safe-suite/jobs";
import { createObservability } from "@nx-safe-suite/observability";
import { createGuard } from "@nx-safe-suite/route-guard";
import { createCache, MemoryStore } from "@nx-safe-suite/server-cache";

export const env = createEnv({
  server: { JWT_SECRET: z.string().min(32), WEBHOOK_SECRET: z.string().min(1) },
  runtimeEnv: process.env,
});

export const { getUser, getActor } = createAuth({
  provider: jwt({
    issuer: "https://issuer.test/",
    audience: "compat",
    secret: env.JWT_SECRET,
    // Routes send a header, pages and forms a cookie.
    token: (requestHeaders) =>
      requestHeaders.get("authorization")?.replace(/^Bearer /, "") ??
      /(?:^|; )token=([^;]+)/.exec(requestHeaders.get("cookie") ?? "")?.[1],
  }),
  headers,
  cache: reactCache,
});

export const obs = createObservability({ serviceName: "compat", headers });

export const guard = createGuard({
  getUserFromRequest: getUser,
  actionHeaders: headers,
  rolePermissions: { admin: ["*:*"], reader: ["posts:read"] },
});

export const cache = createCache({ layers: [new MemoryStore()], defaultTtl: 300 });

// Next.js may load this module once per route: what routes share goes in globalThis.
interface Shared {
  posts: Map<string, { id: string; title: string }>;
  loads: number;
  entries: AuditEntry[];
  mails: string[];
}
const scope = globalThis as unknown as { compat?: Shared };
export const shared = (scope.compat ??= {
  posts: new Map([["1", { id: "1", title: "first" }]]),
  loads: 0,
  entries: [],
  mails: [],
});

export const audit = createAuditLog({
  serviceName: "compat",
  transports: [{ send: async (entry) => void shared.entries.push(entry) }],
  context: async () => ({
    ...auditContextFromHeaders(await headers()),
    ...obs.ids(),
    actor: await getActor(),
  }),
});

export const notify = defineJob({
  name: "post.notify",
  schema: z.object({ postId: z.string() }),
  handler: ({ postId }) => void shared.mails.push(postId),
});

export const jobs = createJobs({ store: new MemoryJobStore(), jobs: [notify] });

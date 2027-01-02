import { headers } from "next/headers";
import { z } from "zod";
import { forRequest, withErrorHandling } from "@nx-safe-suite/api-response";
import { createAuditLog, verifyAuditTrail } from "@nx-safe-suite/audit-log";
import type { AuditEntry } from "@nx-safe-suite/audit-log";
import { createAuth } from "@nx-safe-suite/auth";
import { jwt } from "@nx-safe-suite/auth/jwt";
import { createEnv } from "@nx-safe-suite/env";
import { createJobs, defineJob, MemoryJobStore } from "@nx-safe-suite/jobs";
import { createObservability } from "@nx-safe-suite/observability";
import { createGuard } from "@nx-safe-suite/route-guard";
import { createCache, MemoryStore } from "@nx-safe-suite/server-cache";
import { createWebhook, MemoryWebhookStore, on, standard } from "@nx-safe-suite/webhooks";

// All the packages again, on the Edge runtime.
export const runtime = "edge";

const env = createEnv({
  server: { JWT_SECRET: z.string().min(32), WEBHOOK_SECRET: z.string().min(1) },
  runtimeEnv: process.env,
});

const { getUser } = createAuth({
  provider: jwt({ issuer: "https://issuer.test/", audience: "compat", secret: env.JWT_SECRET }),
  headers,
});

const obs = createObservability({ serviceName: "compat-edge", headers });
const guard = createGuard({
  getUserFromRequest: getUser,
  rolePermissions: { admin: ["*:*"] },
  rateLimit: { max: 1000, window: "1m" },
});
const cache = createCache({ layers: [new MemoryStore()], defaultTtl: 300 });

let loads = 0;
const load = cache(async (id: string) => ({ id, loads: ++loads }), { namespace: "edge" });

const entries: AuditEntry[] = [];
const integrity = { secret: env.JWT_SECRET, keyId: "k1" };
const audit = createAuditLog({
  serviceName: "compat-edge",
  transports: [{ send: async (entry) => void entries.push(entry) }],
  context: () => obs.ids(),
  integrity,
});

const mails: string[] = [];
const mail = defineJob({
  name: "mail",
  schema: z.object({ to: z.string() }),
  handler: ({ to }) => void mails.push(to),
});
const jobs = createJobs({ store: new MemoryJobStore(), jobs: [mail] });

export const GET = obs.withRoute(
  "/api/edge",
  withErrorHandling(
    guard.withGuard({ permissions: ["posts:read"] }, async (req, { user }) => {
      await load("a");
      const cached = await obs.span("load", () => load("a"));
      await audit.log({ action: "edge.read", actor: { id: user.id } });
      return forRequest(req).ok({
        id: user.id,
        loads: cached.loads,
        correlationId: entries.at(-1)?.correlationId,
        intact: (await verifyAuditTrail(entries, integrity)).valid,
        mails,
      });
    }),
  ),
);

export const POST = createWebhook({
  name: "compat-edge",
  verifier: standard({ secret: env.WEBHOOK_SECRET }),
  store: new MemoryWebhookStore(),
  events: [
    on("mail.sent", z.object({ data: z.object({ to: z.string() }) }), async ({ id, payload }) => {
      await jobs.enqueue(mail, payload.data, { idempotencyKey: id });
      await jobs.drain();
    }),
  ],
});

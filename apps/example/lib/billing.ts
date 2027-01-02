import { PostgresWebhookStore } from "@nx-safe-suite/webhooks";
import { z } from "zod";
import { audit } from "./audit";
import { cache } from "./cache";
import { db } from "./db";

export const PROJECT_LIMITS = { free: 3, pro: 100 };
export type Plan = keyof typeof PROJECT_LIMITS;

export const SubscriptionUpdated = z.object({
  data: z.object({ organizationId: z.string(), plan: z.enum(["free", "pro"]) }),
});

export const webhookStore = new PostgresWebhookStore({ client: db });

export async function getPlan(organizationId: string): Promise<Plan> {
  const { rows } = await db.query(`select plan from subscription where organization_id = $1`, [
    organizationId,
  ]);
  return rows[0]?.plan ?? "free";
}

/** Called by the billing webhook. */
export async function setPlan(organizationId: string, plan: Plan): Promise<void> {
  const before = await getPlan(organizationId);
  await db.query(
    `insert into subscription (organization_id, plan) values ($1, $2)
     on conflict (organization_id) do update set plan = excluded.plan`,
    [organizationId, plan],
  );
  // Nobody is signed in here, so the organization must be named.
  await cache.tenant(organizationId).invalidateTag("plan");
  await audit.log({
    action: "subscription.update",
    actor: { type: "system", name: "billing", tenantId: organizationId },
    changes: { before: { plan: before }, after: { plan } },
  });
}

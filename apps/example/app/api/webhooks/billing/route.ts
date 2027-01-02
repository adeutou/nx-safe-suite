import { createWebhook, on, standard } from "@nx-safe-suite/webhooks";
import { setPlan, SubscriptionUpdated, webhookStore } from "@/lib/billing";
import { env } from "@/lib/env";
import { obs } from "@/lib/obs";

/** Try it with `pnpm billing acme pro`. */
export const POST = createWebhook({
  name: "billing",
  verifier: standard({ secret: env.BILLING_WEBHOOK_SECRET }),
  store: webhookStore,
  events: [
    on("subscription.updated", SubscriptionUpdated, ({ payload }) =>
      setPlan(payload.data.organizationId, payload.data.plan),
    ),
  ],
  wrap: (event, run) => obs.operation(`webhook.${event.type}`, run),
});

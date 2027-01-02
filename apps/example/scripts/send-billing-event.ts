// Plays the part of the billing provider: pnpm billing <organization> <free|pro>
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createWebhookSender } from "@nx-safe-suite/webhooks";

const [organizationId = "acme", plan = "pro"] = process.argv.slice(2);
if (existsSync(".env")) loadEnvFile();

const { BETTER_AUTH_URL, BILLING_WEBHOOK_SECRET } = process.env;
if (!BETTER_AUTH_URL || !BILLING_WEBHOOK_SECRET) throw new Error("Run `pnpm db:setup` first.");

const webhooks = createWebhookSender({ allowPrivateUrls: true }); // for localhost
await webhooks.send({
  url: new URL("/api/webhooks/billing", BETTER_AUTH_URL).href,
  secret: BILLING_WEBHOOK_SECRET,
  type: "subscription.updated",
  data: { organizationId, plan },
});
console.log(`${organizationId} now has the plan "${plan}".`);

import { z } from "zod";
import { createWebhook, MemoryWebhookStore, on, standard } from "@nx-safe-suite/webhooks";
import { shared } from "@/lib/server";

export const POST = createWebhook({
  name: "compat",
  verifier: standard({ secret: process.env.WEBHOOK_SECRET }),
  store: new MemoryWebhookStore(),
  events: [
    on("mail.sent", z.object({ data: z.object({ to: z.string() }) }), ({ payload }) => {
      shared.mails.push(payload.data.to satisfies string);
    }),
  ],
});

import { createEnv } from "@nx-safe-suite/env";
import { z } from "zod";

export const env = createEnv({
  server: {
    BETTER_AUTH_URL: z.url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    BILLING_WEBHOOK_SECRET: z.string().startsWith("whsec_"),
    CRON_SECRET: z.string().min(16),
    DATABASE_URL: z.url().optional(),
    REDIS_URL: z.url().optional(),
    /** Files of the embedded Postgres, when there is no DATABASE_URL. */
    DATA_DIR: z.string().default(".data/postgres"),
  },
  runtimeEnv: process.env,
});

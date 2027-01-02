import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import { generateSecret } from "@nx-safe-suite/webhooks";

const baseURL = "http://localhost:3100";

// Workers load this file again: they must find the secrets given to the server.
process.env.BILLING_WEBHOOK_SECRET = process.env.E2E_WEBHOOK_SECRET ??= generateSecret();
process.env.CRON_SECRET = process.env.E2E_CRON_SECRET ??= randomBytes(32).toString("hex");

export default defineConfig({
  testDir: "e2e",
  // The tests share one database.
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "tsx e2e/prepare.ts && next start --port 3100",
    url: `${baseURL}/login`,
    timeout: 90_000,
    env: {
      BETTER_AUTH_URL: baseURL,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BILLING_WEBHOOK_SECRET: process.env.BILLING_WEBHOOK_SECRET,
      CRON_SECRET: process.env.CRON_SECRET,
      DATA_DIR: ".data/e2e",
    },
  },
});

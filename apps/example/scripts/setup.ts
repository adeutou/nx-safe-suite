// Writes .env if there is none, then creates the tables and the demonstration accounts.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { generateSecret } from "@nx-safe-suite/webhooks";

if (!existsSync(".env")) {
  const secret = () => randomBytes(32).toString("base64url");
  const settings = {
    BETTER_AUTH_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: secret(),
    BILLING_WEBHOOK_SECRET: generateSecret(),
    CRON_SECRET: secret(),
  };
  const lines = Object.entries(settings).map(([name, value]) => `${name}=${value}\n`);
  writeFileSync(".env", lines.join(""), { mode: 0o600 });
  console.log("Wrote .env with new secrets.");
}
loadEnvFile(); // does not replace variables that are already set

// Read after .env is loaded.
const { migrate, seed, DEMO_PASSWORD } = await import("../lib/setup");
const { db } = await import("../lib/db");
await migrate();
await seed();
await db.close();
console.log(`Ready. Sign in as alice@example.com with the password "${DEMO_PASSWORD}".`);
process.exit();

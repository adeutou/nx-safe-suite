// Writes .env if there is none, then creates the tables and the demonstration accounts.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { generateSecret } from "@nx-safe-suite/webhooks";

const secret = () => randomBytes(32).toString("base64url");
const settings = {
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: secret(),
  BILLING_WEBHOOK_SECRET: generateSecret(),
  CRON_SECRET: secret(),
};
const lines = Object.entries(settings).map(([name, value]) => `${name}=${value}\n`);
try {
  // "wx" fails if the file exists, so that its secrets are never replaced.
  writeFileSync(".env", lines.join(""), { flag: "wx", mode: 0o600 });
  console.log("Wrote .env with new secrets.");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}
loadEnvFile(); // does not replace variables that are already set

// Read after .env is loaded.
const { migrate, seed } = await import("../lib/setup");
const { db } = await import("../lib/db");
await migrate();
await seed();
await db.close();
console.log("Ready. The README lists the demonstration accounts.");
process.exit();

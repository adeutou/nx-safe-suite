// Starts each run with an empty embedded database. With DATABASE_URL, give a new one.
import { rmSync } from "node:fs";
import { db } from "../lib/db";
import { migrate, seed } from "../lib/setup";

rmSync(".data/e2e", { recursive: true, force: true });
await migrate();
await seed();
await db.close();
process.exit();

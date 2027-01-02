// A worker in its own process. In the mode "dies", it is killed in the middle of its first job.
import { Redis } from "ioredis";
import { Pool } from "pg";
import {
  createJobs,
  defineJob,
  fromIoredis,
  PostgresJobStore,
  RedisJobStore,
} from "../../src/index";

const [kind, name, ledger, mode] = process.argv.slice(2) as [string, string, string, string];
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const store =
  kind === "postgres"
    ? new PostgresJobStore({ client: pool, table: name })
    : new RedisJobStore({ client: fromIoredis(new Redis(process.env.REDIS_URL!)), prefix: name });

const job = defineJob<number>({
  name: "n",
  maxAttempts: 20,
  handler: async (n, ctx) => {
    await ctx.once("step", async () => {
      await pool.query(`INSERT INTO ${ledger} VALUES ($1, 'step')`, [n]);
    });
    // No cleanup, no exit handler: the saved step is all that remains.
    if (mode === "dies") process.kill(process.pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await pool.query(`INSERT INTO ${ledger} VALUES ($1, 'end')`, [n]);
  },
});

createJobs({ store, jobs: [job], lease: 1000, concurrency: 5 }).work({ pollInterval: 50 });

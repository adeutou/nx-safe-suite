import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { type Dialect, PGliteDialect, PostgresDialect } from "kysely";
import { Pool } from "pg";
import { env } from "./env";
import { singleton } from "./singleton";

export interface Queryable {
  // The same signature as `pg`, which the stores of `jobs` and `webhooks` accept.
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface Database extends Queryable {
  /** Commits if `run` succeeds, and rolls back if it throws. */
  transaction<T>(run: (tx: Queryable) => Promise<T>): Promise<T>;
  /** For Better Auth, which uses the same database. */
  dialect: Dialect;
  close(): Promise<void>;
}

function connect(connectionString: string): Database {
  const pool = new Pool({ connectionString });
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await run(client);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
    dialect: new PostgresDialect({ pool }),
    close: () => pool.end(),
  };
}

/** Postgres inside this process, so that the example runs without installing anything. */
function embed(directory: string): Database {
  let instance: PGlite | undefined;
  // Opened by the first query: `next build` loads this module in several processes.
  const open = () => {
    if (!instance) {
      mkdirSync(directory, { recursive: true });
      instance = new PGlite(directory);
    }
    return instance;
  };
  return {
    query: (text, params) => open().query(text, params),
    transaction: (run) => open().transaction((tx) => run(tx)),
    dialect: new PGliteDialect({ pglite: open }),
    close: async () => instance?.close(),
  };
}

export const db = singleton("db", () =>
  env.DATABASE_URL ? connect(env.DATABASE_URL) : embed(env.DATA_DIR),
);

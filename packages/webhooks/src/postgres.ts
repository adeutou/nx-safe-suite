import type { WebhookStore } from "./store";

/** What is needed from a client. A `Pool` or a `Client` of `pg` matches it directly. */
export interface PostgresClient {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

/** Adapts a Prisma client. */
export function fromPrisma(prisma: {
  $queryRawUnsafe(query: string, ...values: any[]): PromiseLike<unknown>;
}): PostgresClient {
  return {
    query: async (text, params = []) => ({
      rows: (await prisma.$queryRawUnsafe(text, ...(params as unknown[]))) as unknown[],
    }),
  };
}

export interface PostgresWebhookStoreOptions {
  client: PostgresClient;
  /** May include a schema. Defaults to `"nss_webhooks"`. */
  table?: string;
}

function parseTable(table: string): { quoted: string; base: string } {
  if (!/^[a-z_]\w*(?:\.[a-z_]\w*)?$/i.test(table)) {
    throw new Error(`PostgresWebhookStore: invalid table name ${JSON.stringify(table)}.`);
  }
  const parts = table.split(".");
  return { quoted: parts.map((part) => `"${part}"`).join("."), base: parts.at(-1)! };
}

function schemaStatements(table: string): string[] {
  const { quoted, base } = parseTable(table);
  return [
    `CREATE TABLE IF NOT EXISTS ${quoted} (
  key        text PRIMARY KEY,
  token      text,
  expires_at timestamptz NOT NULL
)`,
    `CREATE INDEX IF NOT EXISTS "${base}_expires" ON ${quoted} (expires_at)`,
  ];
}

/** The SQL that creates the table, to put in a migration. */
export function postgresSchema(table = "nss_webhooks"): string {
  return schemaStatements(table)
    .map((statement) => `${statement};\n`)
    .join("");
}

// Sent as text and converted by the query: clients disagree on how to encode numbers.
const AFTER = "now() + ($3::text)::float8 * interval '1 millisecond'";

/** Keeps the handled events in a table. The token is null once an event is handled. */
export class PostgresWebhookStore implements WebhookStore {
  private readonly client: PostgresClient;
  private readonly tableName: string;
  private readonly table: string;

  constructor(options: PostgresWebhookStoreOptions) {
    this.client = options.client;
    this.tableName = options.table ?? "nss_webhooks";
    this.table = parseTable(this.tableName).quoted;
  }

  /** Creates the table and its index if needed. Prefer a migration in production. */
  async migrate(): Promise<void> {
    // IF NOT EXISTS fails when several servers start at once, so they take turns. The
    // lock needs a transaction: a single statement is one, whatever the client.
    await this.client.query(`DO $nss$ BEGIN
PERFORM pg_advisory_xact_lock(hashtext('${this.table}'));
${postgresSchema(this.tableName)}END $nss$`);
  }

  async claim(key: string, token: string, leaseMs: number) {
    // The row may be deleted between the two queries, hence the loop.
    for (let i = 0; i < 5; i++) {
      const claimed = await this.client.query(
        `INSERT INTO ${this.table} AS t (key, token, expires_at)
         VALUES ($1::text, $2::text, ${AFTER})
         ON CONFLICT (key) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
         WHERE t.expires_at <= now()
         RETURNING key`,
        [key, token, String(leaseMs)],
      );
      if (claimed.rows.length > 0) return "claimed" as const;
      const { rows } = await this.client.query(
        `SELECT token FROM ${this.table} WHERE key = $1::text AND expires_at > now()`,
        [key],
      );
      if (rows.length > 0) {
        const [row] = rows as Array<{ token: string | null }>;
        return row!.token === null ? ("done" as const) : ("processing" as const);
      }
    }
    throw new Error("PostgresWebhookStore: could not reserve the event.");
  }

  async complete(key: string, token: string, retentionMs: number): Promise<boolean> {
    const { rows } = await this.client.query(
      `INSERT INTO ${this.table} AS t (key, token, expires_at)
       VALUES ($1::text, NULL, ${AFTER})
       ON CONFLICT (key) DO UPDATE SET token = NULL, expires_at = excluded.expires_at
       WHERE t.token = $2::text OR t.expires_at <= now()
       RETURNING key`,
      [key, token, String(retentionMs)],
    );
    return rows.length > 0;
  }

  async release(key: string, token: string): Promise<void> {
    await this.client.query(`DELETE FROM ${this.table} WHERE key = $1::text AND token = $2::text`, [
      key,
      token,
    ]);
  }

  async purge(): Promise<void> {
    await this.client.query(`DELETE FROM ${this.table} WHERE expires_at <= now()`);
  }
}

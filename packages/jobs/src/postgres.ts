import type {
  JobFailure,
  JobRecord,
  JobState,
  JobStore,
  JobUpdate,
  ListOptions,
  NewJob,
} from "./store";

/** What is needed from a client. A `Pool` or a `Client` of `pg` matches it directly. */
export interface PostgresClient {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

/** Adapts a Prisma client, or the `tx` of `prisma.$transaction()`. */
export function fromPrisma(prisma: {
  $queryRawUnsafe(query: string, ...values: any[]): PromiseLike<unknown>;
}): PostgresClient {
  return {
    query: async (text, params = []) => ({
      rows: (await prisma.$queryRawUnsafe(text, ...(params as unknown[]))) as unknown[],
    }),
  };
}

export interface PostgresJobStoreOptions {
  client: PostgresClient;
  /** May include a schema. Defaults to `"nss_jobs"`. */
  table?: string;
}

function parseTable(table: string): { quoted: string; base: string } {
  if (!/^[a-z_]\w*(?:\.[a-z_]\w*)?$/i.test(table)) {
    throw new Error(`PostgresJobStore: invalid table name ${JSON.stringify(table)}.`);
  }
  const parts = table.split(".");
  return { quoted: parts.map((part) => `"${part}"`).join("."), base: parts.at(-1)! };
}

function schemaStatements(table: string): string[] {
  const { quoted, base } = parseTable(table);
  return [
    `CREATE TABLE IF NOT EXISTS ${quoted} (
  id              text PRIMARY KEY,
  name            text NOT NULL,
  state           text NOT NULL,
  payload         text NOT NULL,
  metadata        text NOT NULL,
  idempotency_key text,
  attempts        integer NOT NULL DEFAULT 0,
  errors          text NOT NULL DEFAULT '[]',
  checkpoints     text NOT NULL DEFAULT '{}',
  token           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  available_at    timestamptz NOT NULL,
  expires_at      timestamptz
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "${base}_idempotency" ON ${quoted} (name, idempotency_key)`,
    `CREATE INDEX IF NOT EXISTS "${base}_due" ON ${quoted} (available_at) WHERE state IN ('queued', 'running')`,
    `CREATE INDEX IF NOT EXISTS "${base}_state" ON ${quoted} (state, updated_at)`,
    `CREATE INDEX IF NOT EXISTS "${base}_expires" ON ${quoted} (expires_at) WHERE expires_at IS NOT NULL`,
  ];
}

/** The SQL that creates the table, to put in a migration. */
export function postgresSchema(table = "nss_jobs"): string {
  return schemaStatements(table)
    .map((statement) => `${statement};\n`)
    .join("");
}

/** Dates come back as numbers, whatever the client does with timestamps. */
const COLUMNS = `t.id, t.name, t.state, t.payload, t.metadata, t.idempotency_key, t.attempts,
  t.errors, t.checkpoints,
  (extract(epoch FROM t.created_at) * 1000)::float8 AS created_at,
  (extract(epoch FROM t.updated_at) * 1000)::float8 AS updated_at,
  (extract(epoch FROM t.available_at) * 1000)::float8 AS available_at,
  (extract(epoch FROM t.expires_at) * 1000)::float8 AS expires_at`;

const NOT_EXPIRED = "(t.expires_at IS NULL OR t.expires_at > now())";

// Every parameter is sent as text and converted by the query: clients disagree on
// how to encode numbers and arrays.
const int = (n: number) => `($${n}::text)::integer`;
const after = (n: number) => `now() + ($${n}::text)::float8 * interval '1 millisecond'`;

interface Row {
  id: string;
  name: string;
  state: JobState;
  payload: string;
  metadata: string;
  idempotency_key: string | null;
  attempts: number;
  errors: string;
  checkpoints: string;
  created_at: number;
  updated_at: number;
  available_at: number;
  expires_at: number | null;
}

function toRecord(row: Row): JobRecord {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    payload: JSON.parse(row.payload),
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    ...(row.idempotency_key !== null ? { idempotencyKey: row.idempotency_key } : {}),
    attempts: Number(row.attempts),
    errors: JSON.parse(row.errors) as JobFailure[],
    checkpoints: JSON.parse(row.checkpoints) as Record<string, unknown>,
    createdAt: Math.floor(Number(row.created_at)),
    updatedAt: Math.floor(Number(row.updated_at)),
    availableAt: Math.floor(Number(row.available_at)),
    ...(row.expires_at !== null ? { expiresAt: Math.floor(Number(row.expires_at)) } : {}),
  };
}

/**
 * Keeps jobs in a Postgres table. Pass `tx` to `enqueue` to add a job in the
 * same transaction as your own changes.
 */
export class PostgresJobStore implements JobStore<PostgresClient> {
  private readonly client: PostgresClient;
  private readonly tableName: string;
  private readonly table: string;

  constructor(options: PostgresJobStoreOptions) {
    this.client = options.client;
    this.tableName = options.table ?? "nss_jobs";
    this.table = parseTable(this.tableName).quoted;
  }

  /** Creates the table and its indexes if needed. Prefer a migration in production. */
  async migrate(): Promise<void> {
    // IF NOT EXISTS fails when several servers start at once, so they take turns. The
    // lock needs a transaction: a single statement is one, whatever the client.
    await this.client.query(`DO $nss$ BEGIN
PERFORM pg_advisory_xact_lock(hashtext('${this.table}'));
${postgresSchema(this.tableName)}END $nss$`);
  }

  private async rows(
    text: string,
    params: Array<string | null>,
    client = this.client,
  ): Promise<Row[]> {
    return (await client.query(text, params)).rows as Row[];
  }

  async insert(
    job: NewJob,
    tx: PostgresClient = this.client,
  ): Promise<{ job: JobRecord; created: boolean }> {
    const key = job.idempotencyKey ?? null;
    // The other job may be deleted between the two queries, hence the loop.
    for (let i = 0; i < 5; i++) {
      // An expired job that was not purged yet is replaced.
      const [inserted] = await this.rows(
        `INSERT INTO ${this.table} AS t
           (id, name, state, payload, metadata, idempotency_key, available_at)
         VALUES ($1::text, $2::text, 'queued', $3::text, $4::text, $5::text, ${after(6)})
         ON CONFLICT (name, idempotency_key) DO UPDATE SET
           id = excluded.id, state = excluded.state, payload = excluded.payload,
           metadata = excluded.metadata, attempts = 0, errors = '[]', checkpoints = '{}',
           token = NULL, created_at = now(), updated_at = now(),
           available_at = excluded.available_at, expires_at = NULL
         WHERE t.expires_at <= now()
         RETURNING ${COLUMNS}`,
        [
          job.id,
          job.name,
          JSON.stringify(job.payload),
          JSON.stringify(job.metadata),
          key,
          String(job.delayMs),
        ],
        tx,
      );
      if (inserted) return { job: toRecord(inserted), created: true };

      const [existing] = await this.rows(
        `SELECT ${COLUMNS} FROM ${this.table} t
         WHERE t.name = $1::text AND t.idempotency_key = $2::text AND ${NOT_EXPIRED}`,
        [job.name, key],
        tx,
      );
      if (existing) return { job: toRecord(existing), created: false };
    }
    throw new Error(`PostgresJobStore: could not insert job "${job.name}".`);
  }

  async claim(
    names: string[],
    limit: number,
    leaseMs: number,
    token: string,
  ): Promise<JobRecord[]> {
    // MATERIALIZED: Postgres may otherwise run the subquery several times and
    // lock more than `limit` jobs.
    const rows = await this.rows(
      `WITH due AS MATERIALIZED (
         SELECT id, available_at FROM ${this.table}
         WHERE state IN ('queued', 'running') AND available_at <= now()
           AND name IN (SELECT jsonb_array_elements_text(($1::text)::jsonb))
         ORDER BY available_at
         LIMIT ${int(2)}
         FOR UPDATE SKIP LOCKED
       ), claimed AS (
         UPDATE ${this.table} t
         SET state = 'running', attempts = t.attempts + 1, token = $4::text,
             updated_at = now(), available_at = ${after(3)}
         FROM due WHERE t.id = due.id
         RETURNING ${COLUMNS}, due.available_at AS due_at
       )
       SELECT * FROM claimed ORDER BY due_at`,
      [JSON.stringify(names), String(limit), String(leaseMs), token],
    );
    return rows.map(toRecord);
  }

  async update(id: string, token: string, update: JobUpdate): Promise<boolean> {
    const { state, delayMs, retentionMs, attempts, errors, checkpoints } = update;
    const optional = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
    const rows = await this.rows(
      `UPDATE ${this.table} SET
         state = $3::text,
         token = CASE WHEN $3::text = 'running' THEN token END,
         updated_at = now(),
         available_at = coalesce(${after(4)}, available_at),
         expires_at = coalesce(${after(5)}, expires_at),
         attempts = coalesce(${int(6)}, attempts),
         errors = coalesce($7::text, errors),
         checkpoints = coalesce($8::text, checkpoints)
       WHERE id = $1::text AND token = $2::text AND state = 'running'
       RETURNING id`,
      [
        id,
        token,
        state,
        optional(delayMs),
        optional(retentionMs),
        optional(attempts),
        optional(errors),
        optional(checkpoints),
      ],
    );
    return rows.length > 0;
  }

  async get(id: string): Promise<JobRecord | undefined> {
    const [row] = await this.rows(
      `SELECT ${COLUMNS} FROM ${this.table} t WHERE t.id = $1::text AND ${NOT_EXPIRED}`,
      [id],
    );
    return row && toRecord(row);
  }

  async list({ state, name, limit = 50, offset = 0 }: ListOptions): Promise<JobRecord[]> {
    const rows = await this.rows(
      `SELECT ${COLUMNS} FROM ${this.table} t
       WHERE t.state = $1::text AND ($2::text IS NULL OR t.name = $2::text) AND ${NOT_EXPIRED}
       ORDER BY t.updated_at DESC, t.id LIMIT ${int(3)} OFFSET ${int(4)}`,
      [state, name ?? null, String(limit), String(offset)],
    );
    return rows.map(toRecord);
  }

  async count(): Promise<Record<JobState, number>> {
    const { rows } = await this.client.query(
      `SELECT t.state, count(*)::integer AS total FROM ${this.table} t
       WHERE ${NOT_EXPIRED} GROUP BY t.state`,
    );
    const counts = { queued: 0, running: 0, completed: 0, dead: 0 };
    for (const { state, total } of rows as Array<{ state: JobState; total: number }>) {
      counts[state] = Number(total);
    }
    return counts;
  }

  async retry(id: string): Promise<boolean> {
    const rows = await this.rows(
      `UPDATE ${this.table} t
       SET state = 'queued', attempts = 0, updated_at = now(), available_at = now(),
           expires_at = NULL
       WHERE t.id = $1::text AND t.state = 'dead' AND ${NOT_EXPIRED}
       RETURNING t.id`,
      [id],
    );
    return rows.length > 0;
  }

  async remove(id: string): Promise<boolean> {
    const rows = await this.rows(
      `DELETE FROM ${this.table}
       WHERE id = $1::text AND NOT (state = 'running' AND available_at > now())
       RETURNING id`,
      [id],
    );
    return rows.length > 0;
  }

  async purge(): Promise<void> {
    await this.client.query(`DELETE FROM ${this.table} WHERE expires_at <= now()`);
  }
}

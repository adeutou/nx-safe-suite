import { getMigrations } from "better-auth/db/migration";
import { auth } from "./auth";
import { webhookStore } from "./billing";
import { db } from "./db";
import { jobStore } from "./jobs";

export const DEMO_PASSWORD = "demo-password";

const TABLES = [
  `create table if not exists project (
    id uuid primary key,
    organization_id text not null references organization (id) on delete cascade,
    name text not null,
    created_by text not null,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists project_organization on project (organization_id)`,
  `create table if not exists subscription (
    organization_id text primary key references organization (id) on delete cascade,
    plan text not null
  )`,
  `create table if not exists activity (
    id text primary key,
    organization_id text not null,
    message text not null,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists audit_entry (
    id text primary key,
    organization_id text,
    created_at timestamptz not null,
    entry jsonb not null
  )`,
  `create index if not exists audit_entry_organization
    on audit_entry (organization_id, created_at desc)`,
];

/** Creates the missing tables. Can run again at each deployment. */
export async function migrate(): Promise<void> {
  await (await getMigrations(auth.options)).runMigrations();
  for (const statement of TABLES) await db.query(statement);
  await jobStore.migrate();
  await webhookStore.migrate();
}

const ORGANIZATIONS = { acme: "Acme", globex: "Globex" };
const USERS = [
  { name: "Alice", roles: { acme: "owner", globex: "member" } },
  { name: "Bob", roles: { acme: "member" } },
  { name: "Carol", roles: { globex: "owner" } },
];

/** Accounts with a known password: only for a demonstration. */
export async function seed(): Promise<void> {
  const { password } = await auth.$context;
  for (const [id, name] of Object.entries(ORGANIZATIONS)) {
    await db.query(
      `insert into organization (id, name, slug, "createdAt") values ($1, $2, $1, now())
       on conflict do nothing`,
      [id, name],
    );
  }
  for (const { name, roles } of USERS) {
    const id = name.toLowerCase();
    const { rows: created } = await db.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ($1, $2, $3, true, now(), now()) on conflict do nothing returning id`,
      [id, name, `${id}@example.com`],
    );
    if (created.length === 0) continue;
    await db.query(
      `insert into account
         (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $1, 'credential', $1, $2, now(), now())`,
      [id, await password.hash(DEMO_PASSWORD)],
    );
    for (const [organizationId, role] of Object.entries(roles)) {
      await db.query(
        `insert into member (id, "organizationId", "userId", role, "createdAt")
         values ($1, $2, $3, $4, clock_timestamp())`,
        [`${organizationId}-${id}`, organizationId, id, role],
      );
    }
  }
}

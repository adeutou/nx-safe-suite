import { headers } from "next/headers";
import { auditContextFromHeaders, createAuditLog } from "@nx-safe-suite/audit-log";
import type { AuditEntry } from "@nx-safe-suite/audit-log";
import { db } from "./db";
import { obs } from "./obs";
import { getActor } from "./session";

export const audit = createAuditLog({
  serviceName: "example",
  transports: [
    {
      async send(entry) {
        await db.query(
          `insert into audit_entry (id, organization_id, created_at, entry)
           values ($1, $2, $3, $4)`,
          [entry.id, entry.actor?.tenantId ?? null, entry.timestamp, JSON.stringify(entry)],
        );
      },
    },
  ],
  context: async () => ({
    ...auditContextFromHeaders(await headers()),
    ...obs.ids(),
    actor: await getActor(),
  }),
  // The change is already saved: report the failure rather than tell the user that it failed.
  silent: true,
  onError: (error) => obs.logger.error("audit entry lost", { err: error }),
});

export async function listAuditEntries(organizationId: string): Promise<AuditEntry[]> {
  const { rows } = await db.query(
    `select entry from audit_entry where organization_id = $1 order by created_at desc limit 50`,
    [organizationId],
  );
  return rows.map(({ entry }) => entry);
}

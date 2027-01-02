import { notFound } from "next/navigation";
import { Header } from "@/components/header";
import { listAuditEntries } from "@/lib/audit";
import { can } from "@/lib/permissions";
import { organizationOf } from "@/lib/projects";
import { requirePageUser } from "@/lib/session";

export default async function AuditPage() {
  const user = await requirePageUser();
  if (!can(user, "audit:read")) notFound();
  const entries = await listAuditEntries(organizationOf(user));
  return (
    <>
      <Header />
      <main>
        <h1>Audit log</h1>
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Who</th>
                <th>Action</th>
                <th>Changes</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(({ id, timestamp, actor, action, changes }) => (
                <tr key={id}>
                  <td>{timestamp}</td>
                  <td>{actor?.name ?? actor?.id ?? actor?.type}</td>
                  <td>{action}</td>
                  <td>
                    {changes?.map(({ path, before, after }) => (
                      <div key={path}>
                        {`${path}: ${String(before ?? "none")} → ${String(after ?? "none")}`}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </main>
    </>
  );
}

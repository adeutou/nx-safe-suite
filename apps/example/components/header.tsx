import Link from "next/link";
import { signOut, switchOrganization } from "@/app/actions";
import { db } from "@/lib/db";
import { can } from "@/lib/permissions";
import { requirePageUser } from "@/lib/session";

export async function Header() {
  const user = await requirePageUser();
  const { rows: organizations } = await db.query(
    `select organization.id, organization.name from organization
     join member on member."organizationId" = organization.id
     where member."userId" = $1 order by organization.name`,
    [user.id],
  );
  return (
    <header>
      <nav>
        <Link href="/">Projects</Link>
        {can(user, "audit:read") && <Link href="/audit">Audit log</Link>}
      </nav>
      <form action={switchOrganization}>
        <select
          key={user.organizationId}
          name="organizationId"
          aria-label="Organization"
          defaultValue={user.organizationId}
        >
          {organizations.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <button className="secondary">Switch</button>
      </form>
      <form action={signOut}>
        <span>{`${user.name} (${user.roles.join(", ") || "no role"})`}</span>
        <button className="secondary">Sign out</button>
      </form>
    </header>
  );
}

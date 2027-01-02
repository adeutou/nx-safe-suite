import Link from "next/link";
import { createProjectAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Header } from "@/components/header";
import { listActivity } from "@/lib/jobs";
import { can } from "@/lib/permissions";
import { getWorkspace } from "@/lib/projects";
import { requirePageUser } from "@/lib/session";

export default async function ProjectsPage() {
  const user = await requirePageUser();
  if (!user.organizationId || !can(user, "projects:read")) {
    return (
      <>
        <Header />
        <main>
          <p>You do not belong to an organization.</p>
        </main>
      </>
    );
  }
  const [{ projects, plan, limit }, activity] = await Promise.all([
    getWorkspace(),
    listActivity(user.organizationId),
  ]);
  return (
    <>
      <Header />
      <main>
        <h1>Projects</h1>
        <p className="muted">{`Plan: ${plan}, ${projects.length} of ${limit} projects`}</p>
        <section>
          <ul aria-label="Projects">
            {projects.map(({ id, name }) => (
              <li key={id}>
                <Link href={`/projects/${id}`}>{name}</Link>
              </li>
            ))}
          </ul>
          {projects.length === 0 && <p>No project yet.</p>}
          {can(user, "projects:create") && (
            <ActionForm action={createProjectAction} submit="Create">
              <input name="name" aria-label="Name of the project" required maxLength={80} />
            </ActionForm>
          )}
        </section>
        <section>
          <h2>Activity</h2>
          <ul aria-label="Activity">
            {activity.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        </section>
      </main>
    </>
  );
}

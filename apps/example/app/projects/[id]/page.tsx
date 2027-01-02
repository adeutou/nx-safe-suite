import { notFound } from "next/navigation";
import { isApiError } from "@nx-safe-suite/api-response";
import { deleteProjectAction, renameProjectAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Header } from "@/components/header";
import { can } from "@/lib/permissions";
import { canEdit, getProject, ProjectId } from "@/lib/projects";
import { requirePageUser } from "@/lib/session";

export default async function ProjectPage({ params }: PageProps<"/projects/[id]">) {
  const user = await requirePageUser();
  const { success, data } = ProjectId.safeParse(await params);
  if (!success || !can(user, "projects:read")) notFound();

  const project = await getProject(user, data.id).catch((error) => {
    if (isApiError(error, "PROJECT_NOT_FOUND")) notFound();
    throw error;
  });
  return (
    <>
      <Header />
      <main>
        <h1>{project.name}</h1>
        {(await canEdit(user, project.id)) && (
          <section>
            <h2>Rename</h2>
            <ActionForm action={renameProjectAction} submit="Rename">
              <input type="hidden" name="id" value={project.id} />
              <input
                key={project.name}
                name="name"
                aria-label="New name"
                defaultValue={project.name}
                required
                maxLength={80}
              />
            </ActionForm>
          </section>
        )}
        {can(user, "projects:delete") && (
          <section>
            <h2>Delete</h2>
            <ActionForm action={deleteProjectAction} submit="Delete">
              <input type="hidden" name="id" value={project.id} />
            </ActionForm>
          </section>
        )}
      </main>
    </>
  );
}

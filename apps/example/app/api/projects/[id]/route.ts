import { forRequest, withErrorHandling } from "@nx-safe-suite/api-response";
import { guard } from "@/lib/guard";
import { obs } from "@/lib/obs";
import {
  canEdit,
  deleteProject,
  getProject,
  ProjectId,
  ProjectInput,
  renameProject,
} from "@/lib/projects";

export const GET = obs.withRoute(
  "/api/projects/[id]",
  withErrorHandling(
    guard.withGuard(
      { permissions: ["projects:read"], params: ProjectId },
      async (req, { user, params }) => forRequest(req).ok(await getProject(user, params.id)),
    ),
  ),
);

export const PATCH = obs.withRoute(
  "/api/projects/[id]",
  withErrorHandling(
    guard.withGuard(
      {
        permissions: ["projects:update"],
        params: ProjectId,
        body: ProjectInput,
        policy: ({ user, params }) => canEdit(user, params.id),
      },
      async (req, { user, params, body }) =>
        forRequest(req).ok(await renameProject(user, params.id, body.name)),
    ),
  ),
);

export const DELETE = obs.withRoute(
  "/api/projects/[id]",
  withErrorHandling(
    guard.withGuard(
      { permissions: ["projects:delete"], params: ProjectId },
      async (req, { user, params }) => {
        await deleteProject(user, params.id);
        return forRequest(req).noContent();
      },
    ),
  ),
);

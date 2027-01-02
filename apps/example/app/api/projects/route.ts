import { forRequest, withErrorHandling } from "@nx-safe-suite/api-response";
import { guard } from "@/lib/guard";
import { obs } from "@/lib/obs";
import { createProject, getWorkspace, ProjectInput } from "@/lib/projects";

export const GET = obs.withRoute(
  "/api/projects",
  withErrorHandling(
    guard.withGuard({ permissions: ["projects:read"] }, async (req) =>
      forRequest(req).ok((await getWorkspace()).projects),
    ),
  ),
);

export const POST = obs.withRoute(
  "/api/projects",
  withErrorHandling(
    guard.withGuard(
      { permissions: ["projects:create"], body: ProjectInput },
      async (req, { user, body }) => forRequest(req).created(await createProject(user, body.name)),
    ),
  ),
);

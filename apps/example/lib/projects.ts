import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { z } from "zod";
import type { GuardUser } from "@nx-safe-suite/route-guard";
import { audit } from "./audit";
import { getPlan, type Plan, PROJECT_LIMITS } from "./billing";
import { cache } from "./cache";
import { db } from "./db";
import { errors } from "./errors";
import { announceProject, jobs } from "./jobs";
import { getUser } from "./session";

export interface Project {
  id: string;
  name: string;
  createdBy: string;
}

export const ProjectId = z.object({ id: z.uuid() });
export const ProjectInput = z.object({
  name: z.string().trim().min(1, "Enter a name.").max(80, "80 characters at most."),
});

const COLUMNS = `id, name, created_by as "createdBy"`;

export function organizationOf(user: { organizationId?: string } | null): string {
  if (!user?.organizationId) throw errors.NO_ORGANIZATION();
  return user.organizationId;
}

/** The projects and the plan of the active organization, from the cache. */
export const getWorkspace = cache(
  async (): Promise<{ projects: Project[]; plan: Plan; limit: number }> => {
    const organizationId = organizationOf(await getUser());
    const [{ rows }, plan] = await Promise.all([
      db.query(`select ${COLUMNS} from project where organization_id = $1 order by created_at`, [
        organizationId,
      ]),
      getPlan(organizationId),
    ]);
    return { projects: rows, plan, limit: PROJECT_LIMITS[plan] };
  },
  { namespace: "workspace", tags: ["projects", "plan"] },
);

/**
 * Every query is limited to the organization of the user. The project of another one
 * is "not found", which does not reveal that it exists.
 */
export async function getProject(user: GuardUser, id: string): Promise<Project> {
  const { rows } = await db.query(
    `select ${COLUMNS} from project where id = $1 and organization_id = $2`,
    [id, organizationOf(user)],
  );
  if (!rows[0]) throw errors.PROJECT_NOT_FOUND();
  return rows[0];
}

/** Members change their own projects, owners and administrators change them all. */
export async function canEdit(user: GuardUser, id: string): Promise<boolean> {
  const project = await getProject(user, id);
  return project.createdBy === user.id || user.roles.some((r) => r === "owner" || r === "admin");
}

export async function createProject(user: GuardUser, name: string): Promise<Project> {
  const organizationId = organizationOf(user);
  const project: Project = { id: randomUUID(), name, createdBy: user.id };

  await db.transaction(async (tx) => {
    // One creation at a time per organization, or two could both take the last place.
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [organizationId]);
    const { rows } = await tx.query(
      `select (select count(*)::int from project where organization_id = $1) as count,
              (select plan from subscription where organization_id = $1) as plan`,
      [organizationId],
    );
    const limit = PROJECT_LIMITS[(rows[0].plan ?? "free") as Plan];
    if (rows[0].count >= limit) {
      throw errors.PLAN_LIMIT_REACHED({
        detail: `Your plan allows ${limit} projects.`,
        extensions: { limit },
      });
    }
    await tx.query(
      `insert into project (id, organization_id, name, created_by) values ($1, $2, $3, $4)`,
      [project.id, organizationId, name, user.id],
    );
    // In the same transaction: no project without its job, and no job without its project.
    await jobs.enqueue(
      announceProject,
      { organizationId, author: user.name ?? "Somebody", project: name },
      { tx },
    );
  });

  await cache.invalidateTag("projects");
  await audit.log({
    action: "project.create",
    resource: { type: "project", id: project.id },
    changes: { after: { name } },
  });
  // Runs the job right after the response. The scheduled route /api/jobs handles retries.
  after(() => jobs.drain({ maxDuration: "10s" }));
  return project;
}

export async function renameProject(user: GuardUser, id: string, name: string): Promise<Project> {
  const before = await getProject(user, id);
  await db.query(`update project set name = $3 where id = $1 and organization_id = $2`, [
    id,
    organizationOf(user),
    name,
  ]);
  await cache.invalidateTag("projects");
  await audit.log({
    action: "project.rename",
    resource: { type: "project", id },
    changes: { before: { name: before.name }, after: { name } },
  });
  return { ...before, name };
}

export async function deleteProject(user: GuardUser, id: string): Promise<void> {
  const before = await getProject(user, id);
  await db.query(`delete from project where id = $1 and organization_id = $2`, [
    id,
    organizationOf(user),
  ]);
  await cache.invalidateTag("projects");
  await audit.log({
    action: "project.delete",
    resource: { type: "project", id },
    changes: { before: { name: before.name } },
  });
}

import { createJobs, defineJob, PostgresJobStore } from "@nx-safe-suite/jobs";
import { z } from "zod";
import { db } from "./db";
import { obs } from "./obs";

/** Adds a line to the activity of the organization. A real application would send emails. */
export const announceProject = defineJob({
  name: "project.announce",
  schema: z.object({ organizationId: z.string(), author: z.string(), project: z.string() }),
  handler: async ({ organizationId, author, project }, ctx) => {
    // Jobs run at least once. The ID of the job makes a repetition harmless.
    await db.query(
      `insert into activity (id, organization_id, message) values ($1, $2, $3)
       on conflict (id) do nothing`,
      [ctx.id, organizationId, `${author} created ${project}`],
    );
  },
});

export const jobStore = new PostgresJobStore({ client: db });

export const jobs = createJobs({
  store: jobStore,
  jobs: [announceProject],
  // Logs of a job carry the correlation ID of the request that added it.
  metadata: () => ({ correlationId: obs.ids().correlationId }),
  wrap: (job, run) =>
    obs.operation(job.name, run, { correlationId: job.metadata.correlationId as string }),
});

export async function listActivity(organizationId: string): Promise<string[]> {
  const { rows } = await db.query(
    `select message from activity where organization_id = $1 order by created_at desc limit 10`,
    [organizationId],
  );
  return rows.map(({ message }) => message);
}

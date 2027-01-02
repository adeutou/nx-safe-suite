import { env } from "@/lib/env";
import { jobs } from "@/lib/jobs";

export const maxDuration = 60;

/** Called every minute by a scheduler, for retries and for jobs that were interrupted. */
export const GET = jobs.route({ secret: env.CRON_SECRET, maxDuration: "45s" });

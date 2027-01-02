import { defineErrors, isApiError } from "@nx-safe-suite/api-response";
import { GuardError, ValidationError } from "@nx-safe-suite/route-guard";

/** Thrown by `lib/projects.ts`, for the API and the forms. */
export const errors = defineErrors({
  NO_ORGANIZATION: { status: 403, title: "You do not belong to an organization" },
  PROJECT_NOT_FOUND: { status: 404, title: "Project not found" },
  PLAN_LIMIT_REACHED: { status: 403, title: "Plan limit reached" },
});

/** What a form shows. Unexpected errors are thrown again, as are those of `redirect()`. */
export function toMessage(error: unknown): string {
  if (error instanceof ValidationError) return error.issues.map((i) => i.message).join(" ");
  if (error instanceof GuardError) return error.message;
  if (isApiError(error) && error.status < 500) return error.options.detail ?? error.message;
  throw error;
}

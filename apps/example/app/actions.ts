"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { toMessage } from "@/lib/errors";
import { guard, signInRateLimit } from "@/lib/guard";
import {
  canEdit,
  createProject,
  deleteProject,
  ProjectId,
  ProjectInput,
  renameProject,
} from "@/lib/projects";

export interface FormState {
  error?: string;
}

// Every exported function can be called by anyone, with any argument. Each one therefore
// goes through `guard`, or through Better Auth, which checks the session itself.

const checkPassword = guard.withAction(
  {
    auth: false,
    rateLimit: signInRateLimit,
    input: z.object({
      email: z.email("Enter a valid email address."),
      password: z.string().min(1, "Enter your password.").max(128),
    }),
  },
  async ({ input }) => auth.api.signInEmail({ body: input, headers: await headers() }),
);

export async function signIn(_state: FormState, form: FormData): Promise<FormState> {
  try {
    await checkPassword(form);
  } catch (error) {
    // The same message for both, so that it does not tell which accounts exist.
    if (isAPIError(error) && error.statusCode === 401) {
      return { error: "Wrong email address or password." };
    }
    return { error: toMessage(error) };
  }
  redirect("/");
}

export async function signOut(): Promise<void> {
  await auth.api.signOut({ headers: await headers() });
  redirect("/login");
}

const changeOrganization = guard.withAction(
  { input: z.object({ organizationId: z.string() }) },
  // Refused by Better Auth if the user is not a member.
  async ({ input }) => auth.api.setActiveOrganization({ body: input, headers: await headers() }),
);

export async function switchOrganization(form: FormData): Promise<void> {
  await changeOrganization(form);
  redirect("/");
}

const create = guard.withAction(
  { permissions: ["projects:create"], input: ProjectInput },
  ({ user, input }) => createProject(user, input.name),
);

export async function createProjectAction(_state: FormState, form: FormData): Promise<FormState> {
  try {
    await create(form);
  } catch (error) {
    return { error: toMessage(error) };
  }
  revalidatePath("/");
  return {};
}

const rename = guard.withAction(
  {
    permissions: ["projects:update"],
    input: ProjectId.extend(ProjectInput.shape),
    policy: ({ user, input }) => canEdit(user, input.id),
  },
  ({ user, input }) => renameProject(user, input.id, input.name),
);

export async function renameProjectAction(_state: FormState, form: FormData): Promise<FormState> {
  try {
    await rename(form);
  } catch (error) {
    return { error: toMessage(error) };
  }
  revalidatePath("/", "layout");
  return {};
}

const remove = guard.withAction(
  { permissions: ["projects:delete"], input: ProjectId },
  ({ user, input }) => deleteProject(user, input.id),
);

export async function deleteProjectAction(_state: FormState, form: FormData): Promise<FormState> {
  try {
    await remove(form);
  } catch (error) {
    return { error: toMessage(error) };
  }
  redirect("/");
}

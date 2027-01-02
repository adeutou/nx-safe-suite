"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { audit, guard, shared } from "@/lib/server";

const renamePost = guard.withAction(
  {
    permissions: ["posts:write"],
    input: z.object({ id: z.string(), title: z.string().min(1) }),
  },
  async ({ input }) => {
    shared.posts.set(input.id, input);
    await audit.log({ action: "post.rename" });
  },
);

export async function rename(formData: FormData) {
  await renamePost(formData);
  revalidatePath("/");
}

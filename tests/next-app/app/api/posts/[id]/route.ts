import { z } from "zod";
import { forRequest, withErrorHandling } from "@nx-safe-suite/api-response";
import { audit, cache, guard, jobs, notify, obs, shared } from "@/lib/server";

const params = z.object({ id: z.string() });

const getPost = cache(
  async (id: string) => {
    shared.loads++;
    return shared.posts.get(id) ?? null;
  },
  { namespace: "posts", tags: (id) => [`post:${id}`] },
);

export const GET = obs.withRoute(
  "/api/posts/[id]",
  withErrorHandling(
    guard.withGuard({ permissions: ["posts:read"], params }, async (req, { params }) => {
      const api = forRequest(req);
      const post = await obs.span("post.load", () => getPost(params.id));
      return post ? api.ok(post) : api.notFound({ code: "POST_NOT_FOUND" });
    }),
  ),
);

export const PATCH = obs.withRoute(
  "/api/posts/[id]",
  withErrorHandling(
    guard.withGuard(
      { permissions: ["posts:write"], params, body: z.object({ title: z.string().min(1) }) },
      async (req, { user, params, body }) => {
        const before = shared.posts.get(params.id);
        const after = { id: params.id, title: body.title satisfies string };
        shared.posts.set(params.id, after);
        await cache.invalidateTag(`post:${params.id}`);
        await audit.log({
          action: "post.update",
          actor: { id: user.id satisfies string },
          changes: { before, after },
        });
        await jobs.enqueue(notify, { postId: params.id }, { idempotencyKey: crypto.randomUUID() });
        await jobs.drain();
        return forRequest(req).ok(after);
      },
    ),
  ),
);

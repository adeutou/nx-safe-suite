import { getUser, shared } from "@/lib/server";
import { rename } from "./actions";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getUser();
  return (
    <main>
      <p>{`user:${user?.id ?? "none"}`}</p>
      <p>{`title:${shared.posts.get("1")?.title}`}</p>
      <form action={rename}>
        <input type="hidden" name="id" value="1" />
        <input name="title" />
        <button>Rename</button>
      </form>
    </main>
  );
}

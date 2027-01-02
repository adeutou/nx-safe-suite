import { redirect } from "next/navigation";
import { signIn } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { getUser } from "@/lib/session";

export default async function LoginPage() {
  if (await getUser()) redirect("/");
  return (
    <main className="narrow">
      <h1>Sign in</h1>
      <ActionForm action={signIn} submit="Sign in">
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
      </ActionForm>
    </main>
  );
}

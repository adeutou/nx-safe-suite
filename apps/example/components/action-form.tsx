"use client";

import { type ReactNode, useActionState } from "react";
import type { FormState } from "@/app/actions";

/** A form that shows the error returned by its action. Works before JavaScript loads. */
export function ActionForm({
  action,
  submit,
  children,
}: {
  action: (state: FormState, form: FormData) => Promise<FormState>;
  submit: string;
  children?: ReactNode;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction}>
      {children}
      <button disabled={pending}>{submit}</button>
      {state.error && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
    </form>
  );
}

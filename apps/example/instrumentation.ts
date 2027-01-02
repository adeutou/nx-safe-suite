import { obs } from "@/lib/obs";

export async function register() {
  // A wrong setting stops the server at startup, not at the first request.
  await import("@/lib/env");
}

/** Reports the errors thrown while rendering pages. */
export const onRequestError = obs.onRequestError;

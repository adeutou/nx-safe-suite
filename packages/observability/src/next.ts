/** An exception that Next.js uses to change the flow, not a failure. */
export interface ControlFlow {
  /** Status of the response it leads to, when it ends the request. */
  status?: number;
}

/**
 * Recognises what `redirect()`, `notFound()` and dynamic rendering throw. These
 * must reach Next.js and are not errors to report.
 */
export function asControlFlow(thrown: unknown): ControlFlow | undefined {
  if (thrown === null || typeof thrown !== "object") return undefined;
  const { digest, $$typeof } = thrown as { digest?: unknown; $$typeof?: unknown };
  if ($$typeof === Symbol.for("react.postpone")) return {};
  if (typeof digest !== "string") return undefined;

  // NEXT_REDIRECT;<type>;<url>;<status>;
  if (digest.startsWith("NEXT_REDIRECT;")) {
    return { status: Number(digest.split(";").at(-2)) || 307 };
  }
  // NEXT_HTTP_ERROR_FALLBACK;<status>
  if (digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;")) {
    return { status: Number(digest.split(";")[1]) || 404 };
  }
  if (digest === "NEXT_NOT_FOUND") return { status: 404 };
  return /^(?:NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_TO_CLIENT_SIDE_RENDERING|HANGING_PROMISE_REJECTION)/.test(
    digest,
  )
    ? {}
    : undefined;
}

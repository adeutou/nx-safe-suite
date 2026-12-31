/**
 * Whether a value is an error, including one from another realm: Next.js runs
 * Edge routes in a sandbox whose errors are not `instanceof` ours.
 */
export function isError(value: unknown): value is Error {
  try {
    return value instanceof Error || Object.prototype.toString.call(value) === "[object Error]";
  } catch {
    // Revoked proxy.
    return false;
  }
}

/** `Symbol.for` is shared between realms and between copies of this module. */
const REPORTED = Symbol.for("@nx-safe-suite/observability/reported");

/** For frozen errors, which cannot carry the mark. */
const frozen = new WeakSet<object>();

/** Strings and other primitives have no identity: they are never recognised. */
export function wasReported(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  try {
    return frozen.has(error) || (error as { [REPORTED]?: boolean })[REPORTED] === true;
  } catch {
    return false;
  }
}

/** So that each layer an error crosses does not report it again. */
export function markReported(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  try {
    Object.defineProperty(error, REPORTED, { value: true });
  } catch {
    frozen.add(error);
  }
}

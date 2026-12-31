import { canonicalJson, toPlain } from "./sanitize";
import type { AuditChange } from "./types";

interface Difference {
  /** Kept apart from the joined path so that masking sees whole key names. */
  keys: string[];
  change: AuditChange;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Compares two plain values, as produced by `toPlain`. */
export function collectDifferences(before: unknown, after: unknown): Difference[] {
  const differences: Difference[] = [];

  function compare(a: unknown, b: unknown, keys: string[]): void {
    if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        compare(
          Object.hasOwn(a, key) ? a[key] : undefined,
          Object.hasOwn(b, key) ? b[key] : undefined,
          [...keys, key],
        );
      }
      return;
    }
    if (a === b || (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b))) {
      return;
    }
    const change: AuditChange = {
      path: keys.join("."),
      op: a === undefined ? "added" : b === undefined ? "removed" : "changed",
    };
    if (a !== undefined) change.before = a;
    if (b !== undefined) change.after = b;
    differences.push({ keys, change });
  }

  // A creation or a deletion lists every field.
  const from = before ?? (isObject(after) ? {} : undefined);
  const to = after ?? (isObject(before) ? {} : undefined);
  compare(from, to, []);
  return differences;
}

/**
 * Lists the fields that differ between two snapshots. Nested objects are
 * compared field by field, arrays as a whole.
 *
 * Values are **not** masked here: pass `changes: { before, after }` to
 * `audit.log()` to get masked changes.
 *
 * @example
 * diffChanges({ role: "user", name: "Ada" }, { role: "admin", name: "Ada" });
 * // [{ path: "role", op: "changed", before: "user", after: "admin" }]
 */
export function diffChanges(before: unknown, after: unknown): AuditChange[] {
  return collectDifferences(toPlain(before), toPlain(after)).map(({ change }) => change);
}

/**
 * Serialises arguments into a key without collisions: unlike JSON.stringify,
 * it keeps `undefined`, `NaN`, dates and bigints distinct and ignores the
 * property order. Values it can't tell apart safely are refused.
 */
export function serializeArgs(args: readonly unknown[]): string {
  return `[${args.map(serialize).join(",")}]`;
}

function serialize(value: unknown): string {
  if (value === null || typeof value === "boolean" || value === undefined) return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Object.is(value, -0) ? "0" : String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (Array.isArray(value)) return `[${Array.from(value, serialize).join(",")}]`;
  if (value instanceof Date) return `Date(${value.getTime()})`;
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serialize(v)}`).join(",")}}`;
    }
  }
  throw new TypeError(
    "server-cache: an argument can't be turned into a cache key (only primitives, dates, " +
      "arrays and plain objects can). Pass a `key` function.",
  );
}

const MARK = "nss|";

/**
 * Prefix isolating a tenant. `undefined` is the shared scope. Encoding keeps
 * separators out of the id, so one tenant can't name its way into another.
 */
function scopeOf(tenant: string | undefined): string {
  return tenant === undefined ? `${MARK}-` : `${MARK}t:${encodeURIComponent(tenant)}`;
}

export function buildKey(
  tenant: string | undefined,
  namespace: string | undefined,
  key: string,
): string {
  // Plain keys stay readable, unless they could imitate a scoped one.
  if (tenant === undefined && namespace === undefined && !key.startsWith(MARK)) return key;
  const ns = namespace === undefined ? "-" : `n:${encodeURIComponent(namespace)}`;
  return `${scopeOf(tenant)}|${ns}|${key}`;
}

// Namespaces and tenants are invalidated through reserved tags.
export const userTag = (tenant: string | undefined, tag: string) => `${scopeOf(tenant)}|tag|${tag}`;
export const namespaceTag = (tenant: string | undefined, namespace: string) =>
  `${scopeOf(tenant)}|ns|${namespace}`;
export const tenantTag = (tenant: string) => `${scopeOf(tenant)}|all`;

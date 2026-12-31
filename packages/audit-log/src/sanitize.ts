const MAX_DEPTH = 32;

/** NUL and lone surrogates: rejected by PostgreSQL, which would lose the entry. */
const UNSTORABLE = /[\0\p{Cs}]/gu;

/** Assigns without triggering the `__proto__` setter. */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Deep-copies any value into plain JSON data, so that what is masked, signed
 * and stored is the same thing. Never throws and never returns a reference to
 * the input.
 */
export function toPlain(value: unknown): unknown {
  return visit(value, 0, new Set());
}

function visit(value: unknown, depth: number, ancestors: Set<object>): unknown {
  switch (typeof value) {
    case "string":
      return value.replace(UNSTORABLE, "\uFFFD");
    case "number":
      // Same result as JSON.stringify; `|| 0` also normalises -0.
      return Number.isFinite(value) ? value || 0 : null;
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      return undefined;
  }
  if (value === null) return null;
  if (ancestors.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated]";

  ancestors.add(value);
  try {
    return visitObject(value, depth, ancestors);
  } catch {
    // Revoked proxy, broken toJSON...
    return "[Unreadable]";
  } finally {
    ancestors.delete(value);
  }
}

function visitObject(value: object, depth: number, ancestors: Set<object>): unknown {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[Binary ${value.byteLength} bytes]`;
  }

  // Date, URL, Prisma Decimal, Mongo ObjectId...
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === "function") {
    const json: unknown = toJSON.call(value, "");
    if (json !== value) return visit(json, depth + 1, ancestors);
  }

  if (Array.isArray(value) || value instanceof Set) {
    return Array.from(value as Iterable<unknown>, (item) => {
      const plain = visit(item, depth + 1, ancestors);
      return plain === undefined ? null : plain;
    });
  }
  if (value instanceof RegExp) return String(value);

  const result: Record<string, unknown> = {};
  function add(key: unknown, item: unknown): void {
    const plain = visit(item, depth + 1, ancestors);
    if (plain !== undefined) setOwn(result, String(key).replace(UNSTORABLE, "\uFFFD"), plain);
  }

  if (value instanceof Map) {
    value.forEach((item, key) => add(key, item));
    return result;
  }
  if (value instanceof Error) {
    // Not enumerable; the stack is left out on purpose.
    add("name", value.name);
    add("message", value.message);
  }
  for (const key of Object.keys(value)) {
    let item: unknown;
    try {
      item = (value as Record<string, unknown>)[key];
    } catch {
      item = "[Unreadable]";
    }
    add(key, item);
  }
  return result;
}

/** JSON with sorted keys: equal data gives equal text, whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const members = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

export interface Serializer {
  stringify(value: unknown): string;
  parse(text: string): unknown;
}

const TYPE = "$nss";

/**
 * JSON that preserves Date, BigInt, Map and Set, so a value has the same
 * types whether it comes from memory or from Redis.
 */
export const defaultSerializer: Serializer = {
  stringify: (value) =>
    JSON.stringify(value, function (this: Record<string, unknown>, key, current: unknown) {
      const original = this[key]; // `current` has already been through toJSON()
      if (original instanceof Date) return { [TYPE]: "Date", v: original.getTime() };
      if (typeof original === "bigint") return { [TYPE]: "BigInt", v: String(original) };
      if (original instanceof Map) return { [TYPE]: "Map", v: Array.from(original) };
      if (original instanceof Set) return { [TYPE]: "Set", v: Array.from(original) };
      // Wrap look-alike user data as entries, so it can't be decoded as a type.
      if (isRecord(current) && Object.hasOwn(current, TYPE)) {
        return { [TYPE]: "Object", v: Object.entries(current) };
      }
      return current;
    }),
  parse: (text) =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- becomes unknown
    JSON.parse(text, (_key, value: unknown) => {
      if (!isRecord(value) || !Object.hasOwn(value, TYPE)) return value;
      const v = value["v"] as never;
      switch (value[TYPE]) {
        case "Date":
          return new Date(v === null ? NaN : v);
        case "BigInt":
          return BigInt(v);
        case "Map":
          return new Map(v);
        case "Set":
          return new Set(v);
        case "Object":
          return Object.fromEntries(v);
        default:
          return value;
      }
    }),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

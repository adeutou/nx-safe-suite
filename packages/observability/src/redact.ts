import { isError } from "./errors";

/** What to hide from logs, spans and error messages. */
export interface RedactionOptions {
  /**
   * Field names to redact, in addition to well-known secrets such as
   * `password`, `accessToken` or `cookie`. Case and separators are ignored.
   *
   * @example ["email", "phone"]
   */
  fields?: string[];
  /** Well-known names that are not secrets in this application, e.g. `["pin"]`. */
  allowFields?: string[];
  /**
   * Redact secrets recognised by their format inside any string: JWTs, bearer
   * tokens, private keys, provider API keys, card numbers, URL credentials.
   * Defaults to `true`.
   */
  detectValues?: boolean;
}

export const REDACTED = "[REDACTED]";

/** Returns a plain, JSON-safe copy without secrets. Never throws. */
export type Redactor = (value: unknown, key?: string) => unknown;

const MAX_DEPTH = 10;
const MAX_ITEMS = 100;
const MAX_STRING_LENGTH = 10_000;

// Names are compared once lower-cased and stripped of separators.
const SECRET_PARTS = [
  "password",
  "passwd",
  "passphrase",
  "motdepasse",
  "apikey",
  "privatekey",
  "secretkey",
  "accesskey",
  "credential",
  "creditcard",
  "cardnumber",
  "socialsecurity",
];
// Matched at the end only: `tokenCount` or `cookieConsent` are not secrets.
const SECRET_SUFFIXES = [
  "secret",
  "secrets",
  "token",
  "accesstokens",
  "refreshtokens",
  "authorization",
  "cookie",
  "cookies",
  "sessionid",
  "connectionstring",
];
const SECRET_NAMES = new Set([
  "pwd",
  "pin",
  "otp",
  "cvv",
  "cvc",
  "ssn",
  "iban",
  "jwt",
  "recoverycodes",
  "backupcodes",
]);

const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/(?<![\w-])eyJ[\w-]{5,}\.[\w-]+\.[\w-]*/g, REDACTED],
  [/\b(Bearer|Basic)\s+[\w.~+/-]{8,}=*/gi, `$1 ${REDACTED}`],
  [
    /(?<![\w-])(?:[srp]k_(?:live|test)_\w{8,}|sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abeoprs]-[\w-]{10,}|A[KS]IA[A-Z0-9]{16}|AIza[\w-]{30,}|whsec_[\w+/=]{16,})/g,
    REDACTED,
  ],
  [/(:\/\/)[^\s/:@]*:[^\s/@]+@/g, `$1${REDACTED}@`],
  [/([?&](?:[\w-]*token|api_?key|password|secret|signature)=)[^&#\s]+/gi, `$1${REDACTED}`],
];
const CARD_CANDIDATE = /(?<![\w-])\d(?:[ -]?\d){14,15}(?![\w-])/g;
/** Visa, Mastercard, American Express, Discover. */
const CARD_PREFIX = /^(?:4\d{15}|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|6(?:011|5\d\d)\d{12})$/;

function isCardNumber(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, "");
  if (!CARD_PREFIX.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

function normalizeKey(key: string): string {
  const lower = key.toLowerCase();
  return lower.replace(/[^\p{L}\p{N}]/gu, "") || lower;
}

/** Assigns without triggering the `__proto__` setter. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function createRedactor(options: RedactionOptions = {}): Redactor {
  const { detectValues = true } = options;
  const fields = new Set((options.fields ?? []).map(normalizeKey));
  const allowed = new Set((options.allowFields ?? []).map(normalizeKey));

  function isSecret(key: string, value: unknown): boolean {
    const name = normalizeKey(key);
    if (fields.has(name)) return true;
    // `hasPassword: true` says nothing secret.
    if (allowed.has(name) || value == null || typeof value === "boolean") return false;
    return (
      SECRET_NAMES.has(name) ||
      SECRET_PARTS.some((part) => name.includes(part)) ||
      SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix))
    );
  }

  function redactString(text: string): string {
    // Bounds the work done on huge strings, with room for what redaction removes.
    let result = text.slice(0, 2 * MAX_STRING_LENGTH);
    if (detectValues) {
      for (const [pattern, replacement] of VALUE_PATTERNS) {
        result = result.replace(pattern, replacement);
      }
      result = result.replace(CARD_CANDIDATE, (match) => (isCardNumber(match) ? REDACTED : match));
    }
    const dropped = text.length > 2 * MAX_STRING_LENGTH || result.length > MAX_STRING_LENGTH;
    return dropped ? `${result.slice(0, MAX_STRING_LENGTH)}... [truncated]` : result;
  }

  function visit(value: unknown, depth: number, ancestors: Set<object>): unknown {
    switch (typeof value) {
      case "string":
        return redactString(value);
      case "number":
        return Number.isFinite(value) ? value : String(value);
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
    const error = isError(value) ? value : undefined;
    const { toJSON } = value as { toJSON?: unknown };
    if (!error && typeof toJSON === "function") {
      const json: unknown = toJSON.call(value, "");
      if (json !== value) return visit(json, depth + 1, ancestors);
    }
    if (Array.isArray(value) || value instanceof Set) {
      const size = Array.isArray(value) ? value.length : value.size;
      const items: unknown[] = [];
      for (const item of value) {
        if (items.length === MAX_ITEMS) {
          items.push(`[${size - MAX_ITEMS} more]`);
          break;
        }
        items.push(visit(item, depth + 1, ancestors) ?? null);
      }
      return items;
    }
    if (value instanceof RegExp) return String(value);

    const result: Record<string, unknown> = {};
    let count = 0;
    function add(key: string, item: unknown): void {
      const plain = isSecret(key, item) ? REDACTED : visit(item, depth + 1, ancestors);
      if (plain !== undefined) setOwn(result, key, plain);
    }
    if (error) {
      // Not enumerable, or only sometimes.
      add("name", error.name);
      add("message", error.message);
      add("stack", error.stack);
      if (error.cause !== undefined) add("cause", error.cause);
    }
    const keys = value instanceof Map ? [...value.keys()] : Object.keys(value);
    for (const key of keys) {
      if (error && ["name", "message", "stack", "cause"].includes(key as string)) continue;
      if (++count > MAX_ITEMS) {
        add("[truncated]", `${keys.length - MAX_ITEMS} more`);
        break;
      }
      let item: unknown;
      try {
        item =
          value instanceof Map ? value.get(key) : (value as Record<string, unknown>)[key as string];
      } catch {
        item = "[Unreadable]";
      }
      add(String(key), item);
    }
    return result;
  }

  return (value, key) =>
    key !== undefined && isSecret(key, value) ? REDACTED : visit(value, 0, new Set());
}

import { setOwn, toPlain } from "./sanitize";
import type { AuditChange, AuditMaskingOptions } from "./types";

export const REDACTED = "[REDACTED]";

// Built-in names, compared once lower-cased and stripped of separators.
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

function redactSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of VALUE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result.replace(CARD_CANDIDATE, (match) => (isCardNumber(match) ? REDACTED : match));
}

function normalizeKey(key: string): string {
  const lower = key.toLowerCase();
  return lower.replace(/[^\p{L}\p{N}]/gu, "") || lower;
}

/** Decides what to redact. Works on plain data, as produced by `toPlain`. */
export class Masker {
  private readonly fields: Set<string>;
  private readonly allowed: Set<string>;
  private readonly defaults: boolean;
  private readonly detectValues: boolean;

  constructor(sensitiveFields: string[], options: AuditMaskingOptions = {}) {
    this.fields = new Set(sensitiveFields.map(normalizeKey));
    this.allowed = new Set((options.allowFields ?? []).map(normalizeKey));
    this.defaults = options.defaults ?? true;
    this.detectValues = options.detectValues ?? true;
  }

  /** Masks a value found under `keys`, outermost first. */
  mask(value: unknown, keys: string[] = []): unknown {
    if (keys.some((key) => this.isSensitive(key, value))) return REDACTED;
    if (typeof value === "string") return this.detectValues ? redactSecrets(value) : value;
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => this.mask(item));

    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) setOwn(result, key, this.mask(item, [key]));
    return result;
  }

  private isSensitive(key: string, value: unknown): boolean {
    const name = normalizeKey(key);
    if (this.fields.has(name)) return true;
    if (!this.defaults || this.allowed.has(name)) return false;
    // `hasPassword: true` says nothing secret.
    if (value === null || typeof value === "boolean") return false;
    return (
      SECRET_NAMES.has(name) ||
      SECRET_PARTS.some((part) => name.includes(part)) ||
      SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix))
    );
  }

  /** The change stays visible, only its values are hidden. */
  maskChange(change: AuditChange, keys: string[] = String(change.path).split(".")): AuditChange {
    const masked: AuditChange = { path: change.path, op: change.op };
    // Masked if either side is sensitive, e.g. a token replaced by `null`.
    const redact = keys.some(
      (key) => this.isSensitive(key, change.before) || this.isSensitive(key, change.after),
    );
    for (const side of ["before", "after"] as const) {
      if (change[side] !== undefined) masked[side] = redact ? REDACTED : this.mask(change[side]);
    }
    return masked;
  }
}

/** Set by the logger or validated elsewhere: never masked by field name. */
const STRUCTURAL_FIELDS = new Set([
  "id",
  "timestamp",
  "action",
  "status",
  "service",
  "correlationId",
  "traceId",
  "spanId",
  "expiresAt",
  "integrity",
]);

/** Masks a whole entry, given as plain data. */
export function maskPlainEntry(
  entry: Record<string, unknown>,
  masker: Masker,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    let masked: unknown;
    if (STRUCTURAL_FIELDS.has(key)) {
      masked = value;
    } else if (key === "resource" && value !== null && typeof value === "object") {
      // `type`, `id` and `label` identify the resource: only scan their values.
      masked = Object.fromEntries(
        Object.entries(value).map(([name, item]) => [
          name,
          masker.mask(item, ["type", "id", "label"].includes(name) ? [] : [name]),
        ]),
      );
    } else if (key === "changes" && Array.isArray(value)) {
      masked = value;
    } else if (key === "actor" || key === "payload") {
      masked = masker.mask(value);
    } else {
      masked = masker.mask(value, [key]);
    }
    setOwn(result, key, masked);
  }
  return result;
}

/**
 * Recursively masks sensitive fields in an object.
 * The check ignores case and separators, so "credit_card", "creditCard" and
 * "CREDIT-CARD" all match.
 *
 * - Objects: fields whose keys match `sensitiveFields` are redacted.
 * - Arrays: each element is processed recursively.
 * - Primitives: returned as-is (they have no keys to check).
 *
 * A plain JSON copy is returned — the original object is never mutated. Only
 * the given fields are masked; the automatic masking is applied by the logger.
 */
export function maskSensitiveFields(value: unknown, sensitiveFields: string[]): unknown {
  if (!sensitiveFields.length) return value;
  if (value === null || typeof value !== "object") return value;
  return new Masker(sensitiveFields, { defaults: false, detectValues: false }).mask(toPlain(value));
}

/**
 * Applies PII masking to the `actor` and `payload` of an AuditEntry.
 */
export function maskEntry<T extends { actor?: unknown; payload?: unknown }>(
  entry: T,
  sensitiveFields: string[],
): T {
  if (!sensitiveFields.length) return entry;

  return {
    ...entry,
    ...(entry.actor !== undefined
      ? { actor: maskSensitiveFields(entry.actor, sensitiveFields) }
      : {}),
    ...(entry.payload !== undefined
      ? { payload: maskSensitiveFields(entry.payload, sensitiveFields) }
      : {}),
  };
}

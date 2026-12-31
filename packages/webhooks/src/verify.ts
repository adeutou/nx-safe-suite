import { decode, hmacVerify, sha256, utf8 } from "./crypto";
import type { Encoding, HashName } from "./crypto";
import { toMs } from "./duration";
import type { Duration } from "./duration";
import { secretList, standardKeys } from "./standard";
import type { Secret } from "./standard";

export type VerificationFailure =
  | "missing_signature"
  | "invalid_signature"
  /** The timestamp is too old, or in the future: maybe a replay. */
  | "expired"
  /** The signature is right, but the body cannot be used. */
  | "invalid_body";

const BRAND = Symbol.for("@nx-safe-suite/webhooks/verification-error");

export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";

  constructor(
    readonly reason: VerificationFailure,
    message: string,
  ) {
    super(message);
  }

  get [BRAND](): true {
    return true;
  }
}

/** Also recognises errors made by another copy of this module. */
export function isVerificationError(error: unknown): error is WebhookVerificationError {
  return typeof error === "object" && error !== null && BRAND in error;
}

export interface VerifiedWebhook {
  /** ID given by the sender, to display and to search. */
  id: string;
  /** Identifies the event. Always covered by the signature, unlike some IDs. */
  key: string;
  type: string;
  /** The whole body. */
  payload: unknown;
  /** When it was signed, if the sender says so. */
  timestamp?: Date;
}

export interface WebhookRequest {
  headers: Headers;
  /** The exact text received, before any parsing. */
  body: string;
}

export interface WebhookVerifier {
  /** @throws {WebhookVerificationError} If the request cannot be trusted. */
  verify(request: WebhookRequest): Promise<VerifiedWebhook>;
  /** Largest accepted age of a request, if it is limited. */
  readonly toleranceMs?: number;
}

const MAX_SIGNATURES = 10;

function fail(reason: VerificationFailure, message: string): never {
  throw new WebhookVerificationError(reason, message);
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return fail("invalid_body", "The body is not JSON.");
  }
}

function field(payload: unknown, name: string): string {
  const value =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)[name]
      : undefined;
  if (typeof value === "string" && value !== "") return value;
  return fail("invalid_body", `The body has no "${name}".`);
}

function header(headers: Headers, name: string): string {
  return headers.get(name) || fail("missing_signature", `The header ${name} is missing.`);
}

function checkTimestamp(value: string, toleranceMs: number): Date {
  if (!/^\d{1,11}$/.test(value)) fail("invalid_signature", "The timestamp is not valid.");
  const timestamp = new Date(Number(value) * 1000);
  const age = Date.now() - timestamp.getTime();
  if (Math.abs(age) > toleranceMs) {
    fail("expired", `The request was signed ${Math.round(age / 1000)} seconds ago.`);
  }
  return timestamp;
}

function parseTolerance(tolerance: Duration | undefined, owner: string): number {
  const toleranceMs = toMs(tolerance ?? "5m", `${owner}.tolerance`);
  if (toleranceMs === 0) throw new Error(`${owner}: tolerance must be longer than 0.`);
  return toleranceMs;
}

/** Decodes the signatures, or fails if there is none. */
function decodeAll(values: string[], encoding: Encoding) {
  const signatures = values
    .slice(0, MAX_SIGNATURES)
    .map((value) => decode(value, encoding))
    .filter((value) => value !== undefined);
  return signatures.length > 0
    ? signatures
    : fail("invalid_signature", "The signature is not in the expected format.");
}

async function check(...args: Parameters<typeof hmacVerify>): Promise<void> {
  if (!(await hmacVerify(...args))) fail("invalid_signature", "The signature does not match.");
}

export interface VerifierOptions {
  secret: Secret;
}

export interface TimestampedVerifierOptions extends VerifierOptions {
  /** Largest difference between the time of signature and now. Defaults to `"5m"`. */
  tolerance?: Duration;
}

/**
 * The Standard Webhooks format, used by `createWebhookSender`, OpenAI, Supabase and
 * others. Also accepts the `svix-*` headers of Clerk, Resend and other users of Svix.
 */
export function standard(options: TimestampedVerifierOptions): WebhookVerifier {
  const toleranceMs = parseTolerance(options.tolerance, "standard");
  return {
    toleranceMs,
    async verify({ headers, body }) {
      const keys = standardKeys(options.secret, "standard");
      const prefix = !headers.has("webhook-id") && headers.has("svix-id") ? "svix" : "webhook";
      const id = header(headers, `${prefix}-id`);
      const seconds = header(headers, `${prefix}-timestamp`);
      const signatures = header(headers, `${prefix}-signature`)
        .split(" ")
        .filter((value) => value.startsWith("v1,"))
        .map((value) => value.slice(3));
      await check(keys, decodeAll(signatures, "base64"), `${id}.${seconds}.${body}`);
      const timestamp = checkTimestamp(seconds, toleranceMs);
      const payload = parseJson(body);
      return { id, key: id, type: field(payload, "type"), payload, timestamp };
    },
  };
}

export function stripe(options: TimestampedVerifierOptions): WebhookVerifier {
  const toleranceMs = parseTolerance(options.tolerance, "stripe");
  return {
    toleranceMs,
    async verify({ headers, body }) {
      const secrets = secretList(options.secret, "stripe").map(utf8);
      let seconds = "";
      const signatures: string[] = [];
      for (const part of header(headers, "stripe-signature").split(",")) {
        const [name, value = ""] = part.trim().split("=", 2);
        if (name === "t") seconds = value;
        else if (name === "v1") signatures.push(value);
      }
      await check(secrets, decodeAll(signatures, "hex"), `${seconds}.${body}`);
      const timestamp = checkTimestamp(seconds, toleranceMs);
      const payload = parseJson(body);
      const id = field(payload, "id");
      return { id, key: id, type: field(payload, "type"), payload, timestamp };
    },
  };
}

/**
 * GitHub signs neither a time nor its headers, so events are recognised by their
 * body. The webhook must use the content type `application/json`.
 */
export function github(options: VerifierOptions): WebhookVerifier {
  return {
    async verify({ headers, body }) {
      const secrets = secretList(options.secret, "github").map(utf8);
      const signature = header(headers, "x-hub-signature-256").replace(/^sha256=/, "");
      await check(secrets, decodeAll([signature], "hex"), body);
      const payload = parseJson(body);
      const key = await sha256(body);
      return {
        id: headers.get("x-github-delivery") ?? key,
        key,
        type: headers.get("x-github-event") ?? fail("invalid_body", "x-github-event is missing."),
        payload,
      };
    },
  };
}

/** Shopify signs neither a time nor its headers: events are recognised by topic and body. */
export function shopify(options: VerifierOptions): WebhookVerifier {
  return {
    async verify({ headers, body }) {
      const secrets = secretList(options.secret, "shopify").map(utf8);
      const signature = header(headers, "x-shopify-hmac-sha256");
      await check(secrets, decodeAll([signature], "base64"), body);
      const type =
        headers.get("x-shopify-topic") ?? fail("invalid_body", "x-shopify-topic is missing.");
      const payload = parseJson(body);
      // Several topics can have the same body, e.g. orders/create and orders/paid.
      const key = await sha256(`${type}\n${body}`);
      return { id: headers.get("x-shopify-webhook-id") ?? key, key, type, payload };
    },
  };
}

export interface HmacVerifierOptions extends VerifierOptions {
  /** Header that contains the signature. */
  header: string;
  /** Text before the signature, e.g. `"sha256="`. */
  prefix?: string;
  /** Defaults to `"hex"`. */
  encoding?: Encoding;
  /** Defaults to `"SHA-256"`. */
  hash?: HashName;
  /** Header that contains the time of signature, in seconds. It must be signed too. */
  timestampHeader?: string;
  /** Used with `timestampHeader`. Defaults to `"5m"`. */
  tolerance?: Duration;
  /**
   * What is signed. Defaults to the body, or to `<timestamp>.<body>` with
   * `timestampHeader`.
   */
  message?: (request: { body: string; timestamp: string; headers: Headers }) => string;
  /** The type of the event. Defaults to the `type` of the body. */
  type?: (payload: any, headers: Headers) => string;
  /**
   * A unique ID found in the body. Without it, events are recognised by their whole
   * body. IDs from headers are left out on purpose: they are often not signed.
   */
  id?: (payload: any) => string;
}

/** For other senders that sign with an HMAC. */
export function hmac(options: HmacVerifierOptions): WebhookVerifier {
  const { prefix = "", encoding = "hex", hash = "SHA-256", timestampHeader } = options;
  const toleranceMs = timestampHeader ? parseTolerance(options.tolerance, "hmac") : undefined;
  const message =
    options.message ?? (({ body, timestamp }) => (timestampHeader ? `${timestamp}.${body}` : body));

  /** The callbacks read a body that may lack what they expect. */
  function read(name: "type" | "id", get: () => unknown): string {
    let value: unknown;
    try {
      value = get();
    } catch {
      // Reported below.
    }
    if (typeof value === "string" && value !== "") return value;
    if (typeof value === "number") return String(value);
    return fail("invalid_body", `The ${name} of the event is missing.`);
  }

  return {
    ...(toleranceMs !== undefined ? { toleranceMs } : {}),
    async verify({ headers, body }) {
      const secrets = secretList(options.secret, "hmac").map(utf8);
      const value = header(headers, options.header);
      if (!value.startsWith(prefix)) {
        fail("invalid_signature", "The signature is not in the expected format.");
      }
      const seconds = timestampHeader ? header(headers, timestampHeader) : "";
      const signatures = decodeAll([value.slice(prefix.length)], encoding);
      await check(secrets, signatures, message({ body, timestamp: seconds, headers }), hash);
      const timestamp =
        toleranceMs !== undefined ? checkTimestamp(seconds, toleranceMs) : undefined;
      const payload = parseJson(body);
      const { type, id } = options;
      const key = id ? read("id", () => id(payload)) : await sha256(body);
      return {
        id: key,
        key,
        type: type ? read("type", () => type(payload, headers)) : field(payload, "type"),
        payload,
        ...(timestamp ? { timestamp } : {}),
      };
    },
  };
}

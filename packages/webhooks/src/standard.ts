import { decode, hmacSign, toBase64 } from "./crypto";

/**
 * One secret, or several while you replace one. Undefined ones are skipped, but
 * at least one must be set.
 */
export type Secret = string | undefined | ReadonlyArray<string | undefined>;

export function secretList(secret: Secret, owner: string): string[] {
  const secrets = (Array.isArray(secret) ? secret : [secret]) as Array<string | undefined>;
  const present = secrets.filter((value): value is string => !!value?.trim());
  // An empty key would let anyone sign.
  if (present.length === 0) throw new Error(`${owner}: the secret is empty.`);
  return present;
}

/** Keys of the Standard Webhooks format: base64, with or without `whsec_`. */
export function standardKeys(secret: Secret, owner: string): Uint8Array<ArrayBuffer>[] {
  return secretList(secret, owner).map((value) => {
    const key = decode(value.trim().replace(/^whsec_/, ""), "base64");
    if (!key || key.length < 16) {
      throw new Error(
        `${owner}: the secret must be at least 16 bytes in base64, as made by generateSecret().`,
      );
    }
    return key;
  });
}

/** Makes a secret to share with the receiver of your webhooks. */
export function generateSecret(): string {
  return `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export interface SignOptions {
  secret: Secret;
  /** Unique for each event, and the same when it is sent again. */
  id: string;
  /** The exact text that is sent. */
  body: string;
  /** Defaults to now. */
  timestamp?: Date;
}

/**
 * Signs a webhook in the Standard Webhooks format, and returns its headers.
 * `createWebhookSender` does it for you.
 */
export async function signWebhook(options: SignOptions): Promise<{
  "webhook-id": string;
  "webhook-timestamp": string;
  "webhook-signature": string;
}> {
  const { id, body, timestamp = new Date() } = options;
  if (!/^[\x21-\x2d\x2f-\x7e]{1,255}$/.test(id)) {
    throw new Error("signWebhook: id must have 1 to 255 ASCII characters, without spaces or dots.");
  }
  const seconds = Math.floor(timestamp.getTime() / 1000);
  if (!Number.isFinite(seconds)) throw new Error("signWebhook: timestamp is not a valid date.");
  const signatures: string[] = [];
  for (const key of standardKeys(options.secret, "signWebhook")) {
    signatures.push(`v1,${toBase64(await hmacSign(key, `${id}.${seconds}.${body}`))}`);
  }
  return {
    "webhook-id": id,
    "webhook-timestamp": String(seconds),
    "webhook-signature": signatures.join(" "),
  };
}

export type HashName = "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";
export type Encoding = "hex" | "base64";
type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** Returns undefined if the text is not valid. */
export function decode(text: string, encoding: Encoding): Bytes | undefined {
  if (encoding === "hex") {
    if (text.length % 2 !== 0 || !/^[\da-f]+$/i.test(text)) return undefined;
    return Uint8Array.from(text.match(/../g)!, (pair) => parseInt(pair, 16));
  }
  if (!/^[\w+/-]+={0,2}$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function importKey(secret: Bytes, hash: HashName, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash }, false, [usage]);
}

export async function hmacSign(
  secret: Bytes,
  message: string,
  hash: HashName = "SHA-256",
): Promise<Uint8Array> {
  const key = await importKey(secret, hash, "sign");
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(message)));
}

/** True if one of the secrets made one of the signatures. Compares in constant time. */
export async function hmacVerify(
  secrets: Bytes[],
  signatures: Bytes[],
  message: string,
  hash: HashName = "SHA-256",
): Promise<boolean> {
  const data = utf8(message);
  for (const secret of secrets) {
    const key = await importKey(secret, hash, "verify");
    for (const signature of signatures) {
      if (await crypto.subtle.verify("HMAC", key, signature, data)) return true;
    }
  }
  return false;
}

export async function sha256(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text))));
}

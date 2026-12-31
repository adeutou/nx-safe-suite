/**
 * Names that announce a secret. Deliberately excludes KEY, TOKEN and DSN:
 * many public identifiers use them (Firebase API key, Mapbox token…).
 */
const SECRET_NAME =
  /(?:^|_)(?:SECRET|PASSWORD|PASSWD|PRIVATE_KEY|SERVICE_ROLE|REFRESH_TOKEN|CREDENTIALS|DATABASE_URL)(?:_|$)/i;

export function hasSecretName(key: string): boolean {
  return SECRET_NAME.test(key);
}

/** Formats that are never meant to be public, whatever the variable is called. */
const SECRET_VALUES: [description: string, pattern: RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a Stripe secret key", /^(?:sk|rk)_(?:live|test)_/],
  ["a webhook signing secret", /^whsec_/],
  ["a Supabase secret key", /^sb_secret_/],
  ["an AI provider secret key", /^sk-[\w-]{20,}/],
  ["a GitHub token", /^(?:gh[pousr]_|github_pat_)\w{20,}/],
  ["a GitLab token", /^glpat-[\w-]{20,}/],
  ["a Slack token", /^xox[abeprs]-/],
  ["an npm token", /^npm_\w{20,}/],
  ["a SendGrid API key", /^SG\.[\w-]{16,}\./],
  ["an AWS access key", /^(?:AKIA|ASIA)[A-Z0-9]{16}$/],
  ["a URL with an embedded password", /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i],
];

/** Describes the kind of secret a value looks like, or returns undefined. */
export function describeSecretValue(value: string): string | undefined {
  const trimmed = value.trim();
  const match = SECRET_VALUES.find(([, pattern]) => pattern.test(trimmed));
  if (match) return match[0];
  return isServiceRoleJwt(trimmed) ? "a Supabase service_role key" : undefined;
}

function isServiceRoleJwt(value: string): boolean {
  const payload = /^eyJ[\w-]+\.([\w-]+)\.[\w-]+$/.exec(value)?.[1];
  if (!payload) return false;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { role?: unknown } | null;
    return claims?.role === "service_role";
  } catch {
    return false;
  }
}

const REDACTED = "[redacted]";
const MIN_EXCERPT = 10;

/**
 * Removes a variable's value from a message, including excerpts of 10+
 * characters (JSON.parse, for one, quotes a part of its input). Some Zod
 * messages and many custom ones embed the received value.
 */
export function redact(message: string, value: string | undefined): string {
  if (!value) return message;

  // Replacing "1" everywhere would garble "at least 10": require quotes.
  if (value.length < 4) {
    return message.replace(/(['"`])(.*?)\1/g, (quoted, quote: string, content: string) =>
      content === value ? `${quote}${REDACTED}${quote}` : quoted,
    );
  }

  const minLength = Math.min(MIN_EXCERPT, value.length);
  let output = "";
  let i = 0;
  while (i < message.length) {
    let end = i + minLength;
    if (end <= message.length && value.includes(message.slice(i, end))) {
      while (end < message.length && value.includes(message.slice(i, end + 1))) end++;
      output += REDACTED;
      i = end;
    } else {
      output += message[i++];
    }
  }
  return output;
}

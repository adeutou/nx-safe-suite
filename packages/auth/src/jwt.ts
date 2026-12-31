/**
 * @nx-safe-suite/auth/jwt
 * Tokens of any OpenID Connect provider. Separate, because it needs `jose`.
 *
 * @packageDocumentation
 */

import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { AuthProviderError } from "./errors";
import { compact, idOf, list, record, rolesOf, text } from "./read";
import type { AuthProvider } from "./types";

interface CommonJwtOptions {
  /** Must be the `iss` of the token, exactly. */
  issuer: string | string[];
  /**
   * Must be in the `aud` of the token: the identifier of your API. Without this check, a
   * token made for another application would be accepted.
   */
  audience: string | string[];
  /** Where to find the token. Defaults to the header `Authorization: Bearer`. */
  token?: (headers: Headers) => string | null | undefined;
  /** Called with the reason when a token is refused, to find mistakes. */
  onRejected?: (error: unknown) => void;
}

export type JwtOptions = CommonJwtOptions &
  (
    | {
        /** Address of the public keys of the provider, also called `jwks_uri`. */
        jwksUrl: string;
        secret?: never;
      }
    | {
        /** For tokens signed with a shared secret (HS256), of at least 32 characters. */
        secret: string | undefined;
        jwksUrl?: never;
      }
  );

/** Never HS256 here: the public key could be used as the secret. */
const PUBLIC_KEY_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];

/** The token is wrong. Any other error means that it could not be checked. */
const REJECTED = new Set([
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
]);

function bearer(headers: Headers): string | undefined {
  return /^Bearer +([^\s,]+)$/i.exec(headers.get("authorization") ?? "")?.[1];
}

/**
 * Tokens of Auth0, Cognito, Entra ID, Keycloak, Okta and others.
 *
 * @example
 * jwt({
 *   issuer: "https://example.auth0.com/",
 *   audience: "https://api.example.com",
 *   jwksUrl: "https://example.auth0.com/.well-known/jwks.json",
 * })
 */
export function jwt(options: JwtOptions): AuthProvider<JWTPayload> {
  const { issuer, audience, token: findToken = bearer, onRejected } = options;
  // From JavaScript, or from a missing environment variable. Without them, `jose` would
  // skip the check.
  if (!issuer?.length) throw new Error("jwt: issuer is empty.");
  if (!audience?.length) throw new Error("jwt: audience is empty.");
  const keys = options.jwksUrl ? createRemoteJWKSet(new URL(options.jwksUrl)) : undefined;

  async function verify(token: string): Promise<JWTPayload> {
    const checks = { issuer, audience, requiredClaims: ["exp"] };
    if (keys) {
      return (await jwtVerify(token, keys, { ...checks, algorithms: PUBLIC_KEY_ALGORITHMS }))
        .payload;
    }
    const secret = new TextEncoder().encode(options.secret);
    if (secret.length < 32) throw new Error("the secret must have at least 32 characters.");
    return (await jwtVerify(token, secret, { ...checks, algorithms: ["HS256"] })).payload;
  }

  return {
    name: "jwt",
    async authenticate({ headers }) {
      const token = findToken(headers);
      if (!token) return null;
      let raw: JWTPayload;
      try {
        raw = await verify(token);
      } catch (error) {
        if (REJECTED.has(String(record(error).code))) {
          onRejected?.(error);
          return null;
        }
        const message = error instanceof Error ? error.message : "unknown error";
        throw new AuthProviderError("jwt", `the token could not be checked: ${message}`, {
          cause: error,
        });
      }
      const id = text(raw.sub);
      if (!id) {
        onRejected?.(new Error("The token has no `sub`."));
        return null;
      }
      return compact({
        user: compact({
          id,
          roles: rolesOf(raw),
          permissions: raw.permissions === undefined ? undefined : list(raw.permissions),
          email: text(raw.email),
          emailVerified: typeof raw.email_verified === "boolean" ? raw.email_verified : undefined,
          name: text(raw.name),
          image: text(raw.picture),
          organizationId: idOf(raw.org_id),
          impersonatedBy: text(record(raw.act).sub),
        }),
        sessionId: text(raw.sid),
        expiresAt: new Date(raw.exp! * 1000),
        raw,
      });
    },
  };
}

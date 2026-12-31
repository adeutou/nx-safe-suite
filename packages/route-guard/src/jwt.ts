import type { GuardUser, JwtOptions } from "./types";
import { UnauthorizedError } from "./errors";

/**
 * Extracts the Bearer token from the Authorization header.
 * Returns null if the header is missing or malformed.
 */
export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7).trim() || null;
}

interface JoseModule {
  jwtVerify: (
    token: string,
    key: unknown,
    options: { algorithms: string[]; audience?: string; issuer?: string },
  ) => Promise<{ payload: Record<string, unknown> }>;
  importSPKI: (pem: string, algorithm: string) => Promise<unknown>;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Verifies a JWT and returns the decoded payload as a GuardUser.
 * Uses `jose` under the hood — requires jose to be installed as a
 * peer dependency in the consuming project.
 */
export async function verifyJwt(token: string, opts: JwtOptions): Promise<GuardUser> {
  let jose: JoseModule;

  try {
    // Dynamic import so the package doesn't hard-depend on jose at bundle time
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- keeps the types of jose optional
    jose = (await import("jose" as string)) as JoseModule;
  } catch {
    throw new Error(
      "@nx-safe-suite/route-guard requires `jose` to be installed when using JWT auth. " +
        "Run: pnpm add jose",
    );
  }

  const algorithm = opts.algorithm ?? "HS256";
  // Binary secrets are used as-is: decoding them as text would corrupt the key.
  // For asymmetric algorithms, a string is a PEM-encoded (SPKI) public key.
  let key: unknown = opts.secret;
  if (typeof opts.secret === "string") {
    key = algorithm.startsWith("HS")
      ? new TextEncoder().encode(opts.secret)
      : await jose.importSPKI(opts.secret, algorithm);
  }

  try {
    const { payload } = await jose.jwtVerify(token, key, {
      algorithms: [algorithm],
      ...(opts.audience ? { audience: opts.audience } : {}),
      ...(opts.issuer ? { issuer: opts.issuer } : {}),
    });

    const sub = payload.sub;
    if (typeof sub !== "string" || !sub) {
      throw new UnauthorizedError("JWT payload is missing the 'sub' claim.");
    }

    return {
      ...payload,
      id: sub,
      roles: stringArray(payload["roles"]),
      permissions: stringArray(payload["permissions"]),
    };
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error;
    throw new UnauthorizedError("Invalid or expired JWT.");
  }
}

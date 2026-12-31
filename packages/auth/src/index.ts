/**
 * @nx-safe-suite/auth
 * One typed way to read the current user in Next.js, whatever the provider.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createAuth } from "./auth";
export { authJs, betterAuth, clerk, firstOf, supabase } from "./providers";
export { AuthProviderError, UnauthenticatedError } from "./errors";

export type { Auth, AuthActor, AuthInput, AuthOptions } from "./auth";
export type { AuthJsOptions, BetterAuthOptions, ClerkAuth, SupabaseAuthClient } from "./providers";
export type { AuthProvider, AuthSession, AuthUser, ProviderSession } from "./types";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

/**
 * @nx-safe-suite/env
 * Strict, type-safe environment variable validation for Next.js, powered by Zod.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createEnv } from "./create-env";
export { EnvValidationError } from "./errors";
export type { EnvFieldError } from "./errors";
export type {
  CreateEnvOptions,
  CreatedEnv,
  EnvSchemaRecord,
  EnvironmentName,
  InferEnvSchema,
  OnValidationError,
} from "./types";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

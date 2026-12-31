import type { z } from "zod";

/**
 * Any record of Zod schemas keyed by env var name.
 */
export type EnvSchemaRecord = Record<string, z.ZodTypeAny>;

/**
 * Infers the resulting plain object type from a record of Zod schemas.
 */
export type InferEnvSchema<T extends EnvSchemaRecord> = {
  [K in keyof T]: z.infer<T[K]>;
};

/**
 * Strategy applied when validation fails.
 *
 * - "exit": logs a readable error report and calls `process.exit(1)`.
 *   This is the default — it fails the build/boot process immediately,
 *   which is almost always what you want in a Next.js app or in CI.
 *   Where there is no process to exit (browser, Edge runtime), it logs the
 *   report and throws.
 * - "throw": throws an `EnvValidationError` instead of exiting. Useful in
 *   tests, scripts, or any context where you want to handle the failure
 *   yourself instead of killing the process.
 */
export type OnValidationError = "exit" | "throw";

/** Environments recognised by Next.js. Anything else counts as production. */
export type EnvironmentName = "development" | "test" | "production";

export interface CreateEnvOptions<
  TServer extends EnvSchemaRecord,
  TClient extends EnvSchemaRecord,
  TShared extends EnvSchemaRecord,
> {
  /**
   * Schemas for variables that must only ever be read on the server.
   * Reading one in the browser throws. Names starting with `clientPrefix`
   * are rejected, since Next.js would expose them.
   */
  server?: TServer;

  /**
   * Schemas for variables that are exposed to the browser. In Next.js this
   * means they must be prefixed (by default `NEXT_PUBLIC_`); see
   * `clientPrefix` to override.
   */
  client?: TClient;

  /**
   * Schemas for variables that are valid in both contexts and don't need a
   * prefix (e.g. `NODE_ENV`).
   */
  shared?: TShared;

  /**
   * The actual runtime values to validate against the schemas above.
   * In Next.js, pass `process.env` here, and see `clientEnv` for the browser.
   */
  runtimeEnv: Record<string, string | undefined>;

  /**
   * Client variables, each written out as `process.env.NEXT_PUBLIC_…`.
   *
   * Needed whenever `env` is used in browser code: Next.js only inlines these
   * exact expressions, and `process.env` as a whole is empty in the browser.
   */
  clientEnv?: Record<keyof TClient, string | undefined> &
    Partial<Record<keyof TShared, string | undefined>>;

  /**
   * Fallback values for variables that are not set, per environment. They are
   * validated like any other value. Production has none on purpose. These
   * values live in your source code, so never put real secrets here.
   */
  defaults?: Partial<
    Record<
      Exclude<EnvironmentName, "production">,
      Partial<Record<keyof TServer | keyof TClient | keyof TShared, string>>
    >
  >;

  /** Current environment. Defaults to `NODE_ENV`; unknown values mean production. */
  environment?: EnvironmentName;

  /**
   * Treat empty and whitespace-only values (`DATABASE_URL=`) as not set, so
   * they can't satisfy a required `z.string()`. Defaults to `true`.
   */
  emptyStringAsUndefined?: boolean;

  /**
   * Browser-exposed variables you have checked are safe to publish even
   * though their name or value looks like a secret.
   */
  allowedPublicKeys?: readonly Extract<keyof TClient | keyof TShared, string>[];

  /**
   * Whether this code runs on the server. Defaults to `typeof window ===
   * "undefined"`. Set it to `true` when testing server code under jsdom.
   */
  isServer?: boolean;

  /**
   * Prefix that all `client` keys are expected to start with.
   * Defaults to `"NEXT_PUBLIC_"`, matching Next.js convention.
   * Set to an empty string to disable the check.
   */
  clientPrefix?: string;

  /**
   * What to do when validation fails. Defaults to `"exit"`.
   */
  onValidationError?: OnValidationError;

  /**
   * Skip validation of values and return `runtimeEnv` cast to the expected
   * shape. Server/client separation is still enforced. Useful for contexts like `next lint`, Docker build
   * stages, or any step where the real environment variables intentionally
   * aren't available yet.
   *
   * Defaults to `false`. Prefer leaving this off unless you have a
   * concrete reason to skip validation — it exists as an escape hatch,
   * not a default workflow.
   */
  skipValidation?: boolean;
}

export type CreatedEnv<
  TServer extends EnvSchemaRecord,
  TClient extends EnvSchemaRecord,
  TShared extends EnvSchemaRecord,
> = Readonly<InferEnvSchema<TServer> & InferEnvSchema<TClient> & InferEnvSchema<TShared>>;

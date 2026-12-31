import { EnvValidationError, type EnvFieldError } from "./errors";
import { printEnvErrorReport } from "./format";
import { describeSecretValue, hasSecretName, redact } from "./secrets";
import type {
  CreateEnvOptions,
  CreatedEnv,
  EnvSchemaRecord,
  EnvironmentName,
  OnValidationError,
} from "./types";

const DEFAULT_CLIENT_PREFIX = "NEXT_PUBLIC_";

type RawEnv = Record<string, string | undefined>;

/**
 * Validates `process.env` (or any runtime env object) against Zod schemas,
 * returning a fully typed, immutable object.
 *
 * - Every problem is reported at once, per variable, without its value.
 * - Client variables must carry the public prefix and must not look like
 *   secrets; server variables must not carry that prefix.
 * - In the browser, only `client` and `shared` are validated, and reading a
 *   server variable throws.
 *
 * @example
 * ```ts
 * export const env = createEnv({
 *   server: {
 *     DATABASE_URL: z.string().url(),
 *   },
 *   client: {
 *     NEXT_PUBLIC_API_URL: z.string().url(),
 *   },
 *   runtimeEnv: process.env,
 *   clientEnv: {
 *     NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
 *   },
 * });
 * ```
 */
export function createEnv<
  TServer extends EnvSchemaRecord = {},
  TClient extends EnvSchemaRecord = {},
  TShared extends EnvSchemaRecord = {},
>(options: CreateEnvOptions<TServer, TClient, TShared>): CreatedEnv<TServer, TClient, TShared> {
  type Env = CreatedEnv<TServer, TClient, TShared>;

  const server: EnvSchemaRecord = options.server ?? {};
  const client: EnvSchemaRecord = options.client ?? {};
  const shared: EnvSchemaRecord = options.shared ?? {};
  const clientEnv: RawEnv = options.clientEnv ?? {};
  const allowedPublicKeys: readonly string[] = options.allowedPublicKeys ?? [];
  const {
    runtimeEnv,
    clientPrefix = DEFAULT_CLIENT_PREFIX,
    onValidationError = "exit",
    skipValidation = false,
    emptyStringAsUndefined = true,
    isServer = typeof globalThis.window === "undefined",
  } = options;

  // Mistakes in the schema itself: always checked, even with skipValidation.
  assertSeparation(server, client, shared, clientEnv, clientPrefix);
  assertNoSecretNames({ ...client, ...shared }, allowedPublicKeys);

  const read = (key: string): string | undefined => {
    const value = clientEnv[key] ?? runtimeEnv[key];
    return emptyStringAsUndefined && value?.trim() === "" ? undefined : value;
  };

  const publicSchemas: EnvSchemaRecord = { ...client, ...shared };

  if (skipValidation) {
    if (isServer) return Object.freeze({ ...runtimeEnv, ...definedOnly(clientEnv) }) as Env;
    const values = Object.fromEntries(Object.keys(publicSchemas).map((key) => [key, read(key)]));
    return guardServerKeys(values, server) as Env;
  }

  const environment = resolveEnvironment(options.environment, read("NODE_ENV"));
  // Production never falls back: every value has to be set explicitly.
  const defaults: RawEnv =
    environment === "production" ? {} : (options.defaults?.[environment] ?? {});

  const schemas = isServer ? { ...server, ...publicSchemas } : publicSchemas;
  const values: Record<string, unknown> = {};
  const fieldErrors: EnvFieldError[] = [];

  for (const [key, schema] of Object.entries(schemas)) {
    const raw = read(key) ?? defaults[key];
    const messages: string[] = [];

    if (raw !== undefined && key in publicSchemas && !allowedPublicKeys.includes(key)) {
      const leak = describeLeak(raw, isServer ? server : {}, read);
      if (leak) messages.push(leak);
    }

    // Parsed one by one so a schema that throws doesn't hide other errors.
    try {
      const result = schema.safeParse(raw);
      if (result.success) {
        values[key] = result.data;
      } else if (raw === undefined) {
        const isEmpty = (clientEnv[key] ?? runtimeEnv[key]) !== undefined;
        messages.push(isEmpty ? "Required, but set to an empty value" : "Required, but not set");
      } else {
        messages.push(...result.error.issues.map((issue) => redact(issue.message, raw)));
      }
    } catch (error) {
      // The original message may quote the value (JSON.parse does): name only.
      const name = error instanceof Error ? error.name : "unknown error";
      messages.push(`The schema threw (${name}); details are hidden to protect the value`);
    }

    if (messages.length > 0) fieldErrors.push({ key, messages });
  }

  if (fieldErrors.length > 0) {
    return handleValidationFailure(fieldErrors, onValidationError, environment, isServer);
  }
  return (isServer ? Object.freeze(values) : guardServerKeys(values, server)) as Env;
}

/**
 * Keeps the server/client boundary unambiguous: Next.js decides what reaches
 * the browser from the name alone, so names and sections have to agree.
 */
function assertSeparation(
  server: EnvSchemaRecord,
  client: EnvSchemaRecord,
  shared: EnvSchemaRecord,
  clientEnv: RawEnv,
  clientPrefix: string,
): void {
  if (clientPrefix) {
    const unprefixed = Object.keys(client).filter((key) => !key.startsWith(clientPrefix));
    if (unprefixed.length > 0) {
      throw new Error(
        `Invalid \`client\` schema keys: ${unprefixed.join(", ")}. ` +
          `All client variables must start with "${clientPrefix}", or Next.js will not expose them to the browser. ` +
          `If this is intentional, pass clientPrefix: "" to createEnv to disable this check.`,
      );
    }

    const exposed = Object.keys(server).filter((key) => key.startsWith(clientPrefix));
    if (exposed.length > 0) {
      throw new Error(
        `Invalid \`server\` schema keys: ${exposed.join(", ")}. ` +
          `Variables starting with "${clientPrefix}" are exposed to the browser. ` +
          "Rename them, or move them to `client` if they are public.",
      );
    }
  }

  const keys = [server, client, shared].flatMap((section) => Object.keys(section));
  const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
  if (duplicates.length > 0) {
    throw new Error(
      `Variables declared in more than one section: ${duplicates.join(", ")}. ` +
        "Each variable belongs to exactly one of `server`, `client` or `shared`.",
    );
  }

  const misplaced = Object.keys(clientEnv).filter((key) => !(key in client) && !(key in shared));
  if (misplaced.length > 0) {
    throw new Error(
      `Invalid \`clientEnv\` keys: ${misplaced.join(", ")}. ` +
        "Only variables declared in `client` or `shared` may be passed to the browser.",
    );
  }
}

function assertNoSecretNames(schemas: EnvSchemaRecord, allowed: readonly string[]): void {
  const suspicious = Object.keys(schemas).filter(
    (key) => hasSecretName(key) && !allowed.includes(key),
  );
  if (suspicious.length > 0) {
    throw new Error(
      `These browser-exposed variables look like secrets: ${suspicious.join(", ")}. ` +
        "Move them to `server`. If they are safe to publish, list them in `allowedPublicKeys`.",
    );
  }
}

/** Explains why a public value looks like a leaked secret, never quoting it. */
function describeLeak(
  value: string,
  server: EnvSchemaRecord,
  read: (key: string) => string | undefined,
): string | undefined {
  const kind = describeSecretValue(value);
  if (kind) return `Exposed to the browser, but its value looks like ${kind}`;

  const source = Object.keys(server).find(
    (key) => value.length >= 8 && hasSecretName(key) && read(key) === value,
  );
  return source && `Exposed to the browser, but has the same value as the server secret ${source}`;
}

/**
 * In the browser, a server variable would otherwise read as `undefined` while
 * its type promises a value.
 */
function guardServerKeys(values: Record<string, unknown>, server: EnvSchemaRecord): object {
  const serverKeys = new Set(Object.keys(server));
  return new Proxy(Object.freeze(values), {
    get(target, key, receiver) {
      if (typeof key === "string" && serverKeys.has(key)) {
        throw new Error(`Server variable "${key}" was accessed in the browser.`);
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}

function definedOnly(env: RawEnv): RawEnv {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

/** Anything unknown or unset counts as production, the strictest environment. */
function resolveEnvironment(
  explicit: EnvironmentName | undefined,
  nodeEnv: string | undefined,
): EnvironmentName {
  const name = explicit ?? nodeEnv ?? bundledNodeEnv();
  return name === "development" || name === "test" ? name : "production";
}

function bundledNodeEnv(): string | undefined {
  try {
    // Written in full so that bundlers can inline it in browser code.
    return process.env.NODE_ENV;
  } catch {
    return undefined;
  }
}

function handleValidationFailure(
  fieldErrors: EnvFieldError[],
  strategy: OnValidationError,
  environment: EnvironmentName,
  isServer: boolean,
): never {
  if (strategy === "exit") {
    printEnvErrorReport(fieldErrors, environment);
    // Browsers and the Edge runtime have no process to exit: throw there.
    const proc = globalThis.process as { exit?: (code: number) => never } | undefined;
    if (isServer && typeof proc?.exit === "function") proc.exit(1);
  }
  throw new EnvValidationError(fieldErrors);
}

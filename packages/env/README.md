# @nx-safe-suite/env

> Strict, type-safe environment variable validation for Next.js, powered by Zod.

[![npm version](https://img.shields.io/npm/v/@nx-safe-suite/env)](https://www.npmjs.com/package/@nx-safe-suite/env)
[![license](https://img.shields.io/npm/l/@nx-safe-suite/env)](../../LICENSE)

Part of the [nx-safe-suite](../../README.md) monorepo.

## Why

A missing or malformed environment variable shouldn't surface as a runtime crash three requests into production, or as `undefined` silently flowing through your app. `@nx-safe-suite/env` validates every variable your app needs **once**, at startup, against a [Zod](https://zod.dev) schema — and either gives you back a fully typed object, or fails loudly with a readable report of exactly what's wrong.

It also enforces the server/client boundary that Next.js cares about: variables meant for the browser must be explicitly marked as such (and prefixed, by convention `NEXT_PUBLIC_`), so you can't accidentally leak a server secret into client code through a careless schema.

## Installation

```bash
pnpm add @nx-safe-suite/env zod
```

`zod` is a peer dependency — this package supports both Zod 3 and Zod 4, and uses whichever version is already installed in your project.

## Quick start

Create an `env.ts` file (commonly at the root of your project, or next to `next.config.js`):

```ts
import { createEnv } from "@nx-safe-suite/env";
import { z } from "zod";

export const env = createEnv({
  server: {
    DATABASE_URL: z.string().url(),
    API_SECRET: z.string().min(10),
  },
  client: {
    NEXT_PUBLIC_API_URL: z.string().url(),
  },
  runtimeEnv: process.env,
  // Write each client variable out: see "A note on Next.js bundling" below.
  clientEnv: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
  },
});
```

Then use `env` anywhere instead of `process.env`:

```ts
import { env } from "./env";

const res = await fetch(env.NEXT_PUBLIC_API_URL);
//                       ^? string (validated as a URL)
```

If `DATABASE_URL` is missing or `API_SECRET` is too short, the process exits immediately with a report like:

```
❌ Invalid environment variables (production):

  DATABASE_URL
    → Required, but not set
  API_SECRET
    → Too small: expected string to have >=10 characters

2 variables failed validation. Fix your .env file (or your deployment environment) and restart.
```

## A note on Next.js bundling

In browser code, Next.js replaces the **exact** expression `process.env.NEXT_PUBLIC_FOO` with its value at build time. `process.env` as a whole is empty there, so `runtimeEnv: process.env` alone only works on the server. List every client variable in `clientEnv`; TypeScript reports any you forget. `shared` variables used in the browser go there too (`NODE_ENV: process.env.NODE_ENV`).

## Server/client separation

- `client` keys must start with `NEXT_PUBLIC_`, and `server` keys must not.
- A key belongs to a single section, and `clientEnv` refuses server keys.
- Reading a server variable in the browser throws.

Importing `env.ts` from a client component still ships your schemas, including server variable **names** and `defaults`, to the browser. Values are not shipped. To hide the names as well, use two files, and add `import "server-only"` to the server one.

## Secret detection

A `client` or `shared` variable is rejected when:

- its name announces a secret (`SECRET`, `PASSWORD`, `PRIVATE_KEY`, `SERVICE_ROLE`, `DATABASE_URL`…);
- its value has a known secret format: private keys, Stripe, GitHub, Slack, AWS, or Supabase `service_role` keys, URLs with a password, and others;
- its value equals that of a server variable whose name announces a secret.

This catches common mistakes, not every possible secret. For a false positive, list the variable in `allowedPublicKeys` after checking that it is safe to publish.

## Environments

```ts
createEnv({
  server: { DATABASE_URL: z.string().url() },
  defaults: {
    development: { DATABASE_URL: "postgres://localhost:5432/dev" },
    test: { DATABASE_URL: "postgres://localhost:5432/test" },
  },
  runtimeEnv: process.env,
});
```

Defaults apply only to variables that are not set, and are validated too. The environment comes from `NODE_ENV`. Production has no defaults, and an unknown or missing `NODE_ENV` counts as production. Defaults live in your source code: never put real secrets there.

## API

### `createEnv(options)`

| Option                   | Type                                      | Default          | Description                                                                                                                          |
| ------------------------ | ----------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `server`                 | `Record<string, ZodType>`                 | `{}`             | Variables only read on the server.                                                                                                   |
| `client`                 | `Record<string, ZodType>`                 | `{}`             | Variables exposed to the browser. Keys must start with `clientPrefix`.                                                               |
| `shared`                 | `Record<string, ZodType>`                 | `{}`             | Variables valid in both contexts, no prefix required (e.g. `NODE_ENV`).                                                              |
| `runtimeEnv`             | `Record<string, string \| undefined>`     | —                | **Required.** The values to validate, typically `process.env`.                                                                       |
| `clientEnv`              | `Record<client key, string \| undefined>` | —                | Client variables written out one by one. Needed in browser code.                                                                     |
| `defaults`               | `{ development?, test? }`                 | —                | Fallback values per environment.                                                                                                     |
| `environment`            | `"development" \| "test" \| "production"` | `NODE_ENV`       | Overrides the current environment.                                                                                                   |
| `emptyStringAsUndefined` | `boolean`                                 | `true`           | Treats empty and whitespace-only values as not set.                                                                                  |
| `allowedPublicKeys`      | `string[]`                                | `[]`             | Browser-exposed variables exempt from secret detection.                                                                              |
| `isServer`               | `boolean`                                 | no `window`      | Overrides server detection, e.g. for server tests under jsdom.                                                                       |
| `clientPrefix`           | `string`                                  | `"NEXT_PUBLIC_"` | Public prefix. Pass `""` to disable prefix checks.                                                                                   |
| `onValidationError`      | `"exit" \| "throw"`                       | `"exit"`         | `"exit"` logs a report and exits with code 1, or throws where there is no process to exit. `"throw"` throws an `EnvValidationError`. |
| `skipValidation`         | `boolean`                                 | `false`          | Returns values unvalidated. Schema mistakes are still reported.                                                                      |

Returns a frozen, fully typed object combining `server`, `client`, and `shared` keys, inferred directly from your Zod schemas.

On the client (`typeof window !== "undefined"`), only `client` and `shared` schemas are validated.

Error messages never include values: the value, and any excerpt of 10 or more characters, is replaced with `[redacted]`. A custom message that transforms the value first (hashing, reversing, changing case) can't be recognised, so avoid putting values in messages.

### `EnvValidationError`

Thrown when `onValidationError: "throw"` is set and validation fails.

```ts
import { createEnv, EnvValidationError } from "@nx-safe-suite/env";

try {
  createEnv({ /* ... */, onValidationError: "throw" });
} catch (error) {
  if (error instanceof EnvValidationError) {
    // error.fieldErrors: { key: string; messages: string[] }[]
    console.log(error.fieldErrors);
  }
}
```

## Recipes

### Validate at build and at startup

`createEnv` validates when `env.ts` is first imported. Import it from both places below, so a problem never waits for a request:

```ts
// next.config.ts: fails `next build`
import "./env";

export default {};
```

```ts
// instrumentation.ts: fails when the server starts
export async function register() {
  await import("./env");
}
```

The second matters most when you build once and deploy the same image to several environments.

### Skipping validation in specific stages

Some workflows (a `next lint` step, an early Docker build stage that doesn't have secrets mounted yet) legitimately run without the real environment available. Rather than skipping validation silently and globally, gate it explicitly:

```ts
export const env = createEnv({
  /* ... */
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
});
```

Set `SKIP_ENV_VALIDATION` for the build step only, never in the running container.

### Testing code that uses `env`

Prefer `onValidationError: "throw"` in non-production contexts so failures surface as catchable errors instead of killing the test runner:

```ts
export const env = createEnv({
  /* ... */
  onValidationError: process.env.NODE_ENV === "test" ? "throw" : "exit",
});
```

## License

MIT

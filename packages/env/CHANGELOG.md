# @nx-safe-suite/env

## 0.3.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- ac4abdf: Stricter validation, a firmer server/client boundary and errors that never print values.

  **Added**

  - `clientEnv`: lists client variables so Next.js can inline them. Without it, they are `undefined` in browser code; the previous README advice was wrong.
  - Secret detection for browser-exposed variables, by name, by known value format, and by comparison with server secrets. Use `allowedPublicKeys` for reviewed exceptions.
  - `defaults` for `development` and `test`. Production, and any unknown environment, never falls back.
  - `environment` and `isServer` to override detection.

  **Changed**

  - Empty and whitespace-only values count as not set. Pass `emptyStringAsUndefined: false` for the previous behavior.
  - Reading a server variable in the browser throws instead of returning `undefined`. Set `isServer: true` when testing server code under jsdom.
  - `server` keys starting with `clientPrefix`, and keys declared in several sections, are rejected.
  - Schema mistakes (prefixes, sections, secret names) are reported even with `skipValidation`, which no longer returns undeclared or server values in the browser.
  - Error messages redact the variable's value, and a schema that throws is reported instead of crashing.

  **Fixed**

  - In browsers and the Edge runtime, `onValidationError: "exit"` now throws an `EnvValidationError` instead of failing on the missing `process.exit`.

## 0.1.0

### Minor Changes

- 83f9633: Initial implementation of `createEnv`: strict, type-safe validation of server, client, and shared environment variables backed by Zod, with configurable failure strategy (`exit` or `throw`) and client-prefix enforcement.

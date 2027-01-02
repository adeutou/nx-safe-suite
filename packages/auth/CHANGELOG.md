# @nx-safe-suite/auth

## 0.3.1

### Patch Changes

- a8bdc84: The READMEs say when to use the JWT verification of `auth` rather than the one of `route-guard`, and what the latter does not check.

## 0.3.0

### Minor Changes

- 71c5ce8: Types of `@nx-safe-suite/auth/jwt` are also found with the old `"moduleResolution": "node"`.
- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- 9159e5b: First release: one typed way to read the current user in Server Components, Server Actions and Route Handlers, with adapters for Better Auth, Auth.js, Clerk, Supabase and the tokens of any OpenID Connect provider. No provider is required or imported, and the user can be given to `route-guard` and `audit-log`.

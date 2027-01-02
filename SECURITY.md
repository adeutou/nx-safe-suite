# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use [private vulnerability reporting](https://github.com/adeutou/nx-safe-suite/security/advisories/new) and include:

- the package and its version,
- what an attacker can do, and under which conditions,
- the steps or the code to reproduce it.

The fix is published before the details are.

## Supported versions

Security fixes are made in the latest version of each package. The packages are in version 0.x, so a minor version may contain breaking changes: read its changelog before updating.

## What you can check yourself

| Claim                                                    | How to check it                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Packages are built by this repository's release workflow | `npm audit signatures` in your project, or "Provenance" on the npm page of the package                             |
| What a package installs                                  | The `.cdx.json` file (CycloneDX SBOM) attached to its [release](https://github.com/adeutou/nx-safe-suite/releases) |
| Code is analysed for vulnerabilities                     | The [CodeQL workflow](./.github/workflows/codeql.yml)                                                              |
| What is published works once installed                   | [`check-packages.mjs`](./scripts/check-packages.mjs), run on Node.js 20, 22 and 24                                 |

If `npm audit signatures` reports invalid attestations, try again with `npx npm@11 audit signatures`: npm 10.5 rejects valid ones.

Provenance and SBOMs exist for versions published from January 2027 on.

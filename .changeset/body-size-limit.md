---
"@nx-safe-suite/route-guard": minor
"@nx-safe-suite/api-response": minor
---

JSON bodies over 1 MB are now refused with a 413, before they are parsed. If you accept larger ones, raise the limit with `maxBodyBytes`: in `createGuard` or `withGuard` for route-guard, in the options of `parseJson` for api-response.

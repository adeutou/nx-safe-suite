---
"@nx-safe-suite/jobs": patch
"@nx-safe-suite/webhooks": patch
---

`migrate()` of the Postgres stores no longer fails when several servers call it at the same time on a new database.

# @nx-safe-suite/jobs

## 0.2.2

### Patch Changes

- e11f996: The README lists the guarantees: delivery, crashes, outages, order, idempotency and cancellation.

## 0.2.1

### Patch Changes

- 6ad1d14: `migrate()` of the Postgres stores no longer fails when several servers call it at the same time on a new database.

## 0.2.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.1.0

### Minor Changes

- bf13ab1: First release: typed background jobs with retries, exponential backoff, a dead-letter queue and idempotency. Jobs are kept in Postgres or Redis, and run from a cron route, from `after()` or in a separate worker. With Postgres, they can be added in the same transaction as your data.

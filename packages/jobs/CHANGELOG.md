# @nx-safe-suite/jobs

## 0.1.0

### Minor Changes

- bf13ab1: First release: typed background jobs with retries, exponential backoff, a dead-letter queue and idempotency. Jobs are kept in Postgres or Redis, and run from a cron route, from `after()` or in a separate worker. With Postgres, they can be added in the same transaction as your data.

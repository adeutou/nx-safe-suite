# @nx-safe-suite/audit-log

## 0.3.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.2.0

### Minor Changes

- 55cdda6: Make audit entries traceable, private by default and tamper-evident.

  **Added**

  - Correlation: entry `id`, `correlationId` and `spanId`; `context` resolver, `audit.child()`, `auditContextFromHeaders` and `parseTraceparent`.
  - Actor identity: `type`, `tenantId`, `impersonatedBy`, and `requireActor` to refuse anonymous entries.
  - Change history: `changes: { before, after }` records a masked list of differences; `diffChanges`.
  - Automatic masking of well-known secrets, by field name and by format (`masking`).
  - `QueueTransport`: background writes with batches, retries, bounded memory and `waitUntil`; `audit.flush()` and `audit.close()`.
  - `retention` per action and `audit.purgeExpired()`.
  - `integrity`: HMAC-signed, chained entries, checked with `verifyAuditTrail`.
  - `onError`; `batch` for `HttpTransport` and `PrismaTransport`; `includeId` and `expiresAtField` for `PrismaTransport`.

  **Fixed**

  - `HttpTransport` retried 4xx responses. Only 408, 425 and 429 are now retried, along with 5xx.
  - `HttpTransport` errors no longer include the response body, which may repeat the entry.
  - Cyclic payloads crashed masking, and dates, maps and errors were emptied by it.
  - Extra top-level fields were not masked.
  - An explicit `undefined` for `timestamp` or `status` replaced the default.
  - A transport throwing synchronously prevented the others from running.

  **Changed**

  - Common secret fields are masked without being listed. Use `masking.allowFields` or `masking.defaults: false` to opt out.
  - `sensitiveFields` ignores separators: `creditCard` also matches `credit_card`.
  - Transports receive a frozen, JSON-safe entry; copy it before changing it.
  - `timestamp` is normalised to UTC, and an invalid one is refused.
  - With `silent: true`, failures are written to `console.error` unless `onError` is set.
  - `PrismaTransport` ignores the entry `id` unless `includeId` is set or entries are signed.

## 0.1.0

### Minor Changes

- 1caf876: Initial implementation: createAuditLog with ConsoleTransport, HttpTransport (with retry and timeout), and PrismaTransport (with custom mapEntry). Automatic PII masking via configurable sensitiveFields, enrichment with timestamp/service/status defaults, parallel dispatch to all transports, and silent mode for production resilience. 24 unit tests.

# @nx-safe-suite/webhooks

## 0.3.0

### Minor Changes

- e11f996: New `publicFetch`, in `@nx-safe-suite/webhooks/node`, for webhooks sent to URLs given by customers. It checks the addresses behind the name and connects to these same addresses, so that a hostile DNS server cannot redirect the request to your own network.

## 0.2.1

### Patch Changes

- 6ad1d14: `migrate()` of the Postgres stores no longer fails when several servers call it at the same time on a new database.

## 0.2.0

### Minor Changes

- 71c5ce8: Require Node.js 20 or later (`engines`), the oldest version the packages are tested on. Releases now carry npm provenance and an SBOM.

## 0.1.0

### Minor Changes

- 6d6880d: First release: receive and send webhooks. Signatures of Standard Webhooks, Stripe, GitHub, Shopify and other HMAC senders are verified, events are typed and handled once, and replays are refused. Outgoing webhooks are signed, sent again after a failure, and never sent to private addresses by default.

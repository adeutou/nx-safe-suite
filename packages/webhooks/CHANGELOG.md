# @nx-safe-suite/webhooks

## 0.1.0

### Minor Changes

- 6d6880d: First release: receive and send webhooks. Signatures of Standard Webhooks, Stripe, GitHub, Shopify and other HMAC senders are verified, events are typed and handled once, and replays are refused. Outgoing webhooks are signed, sent again after a failure, and never sent to private addresses by default.

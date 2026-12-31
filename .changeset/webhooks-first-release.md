---
"@nx-safe-suite/webhooks": minor
---

First release: receive and send webhooks. Signatures of Standard Webhooks, Stripe, GitHub, Shopify and other HMAC senders are verified, events are typed and handled once, and replays are refused. Outgoing webhooks are signed, sent again after a failure, and never sent to private addresses by default.

---
"@nx-safe-suite/webhooks": minor
---

New `publicFetch`, in `@nx-safe-suite/webhooks/node`, for webhooks sent to URLs given by customers. It checks the addresses behind the name and connects to these same addresses, so that a hostile DNS server cannot redirect the request to your own network.

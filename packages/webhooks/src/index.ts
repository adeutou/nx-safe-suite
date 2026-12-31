/**
 * @nx-safe-suite/webhooks
 * Receive and send webhooks in Next.js: HMAC signatures, typed events, replay
 * protection, idempotency and retries.
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createWebhook, on } from "./receive";
export { github, hmac, shopify, standard, stripe, WebhookVerificationError } from "./verify";
export { createWebhookSender, WebhookDeliveryError } from "./send";
export { isPrivateHost } from "./url";
export { generateSecret, signWebhook } from "./standard";
export { MemoryWebhookStore } from "./memory";
export { fromPrisma, PostgresWebhookStore, postgresSchema } from "./postgres";
export { fromIoredis, fromNodeRedis, RedisWebhookStore } from "./redis";

export type {
  WebhookEvent,
  WebhookHandler,
  WebhookListener,
  WebhookLog,
  WebhookOptions,
  WebhookSchema,
} from "./receive";
export type {
  HmacVerifierOptions,
  TimestampedVerifierOptions,
  VerificationFailure,
  VerifiedWebhook,
  VerifierOptions,
  WebhookRequest,
  WebhookVerifier,
} from "./verify";
export type { DeliveryResult, OutgoingWebhook, SenderOptions, WebhookSender } from "./send";
export type { Secret, SignOptions } from "./standard";
export type { Encoding, HashName } from "./crypto";
export type { Duration } from "./duration";
export type { PostgresClient, PostgresWebhookStoreOptions } from "./postgres";
export type { RedisScriptClient, RedisWebhookStoreOptions } from "./redis";
export type { WebhookStore } from "./store";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

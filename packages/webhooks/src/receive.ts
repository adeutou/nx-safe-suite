import { sha256 } from "./crypto";
import { toMs } from "./duration";
import type { Duration } from "./duration";
import type { WebhookStore } from "./store";
import { isVerificationError } from "./verify";
import type { VerificationFailure, VerifiedWebhook, WebhookVerifier } from "./verify";

const PURGE_INTERVAL_MS = 3_600_000;

/** A Zod 3 or 4 schema, or anything with the same shape. */
export interface WebhookSchema<Output = unknown> {
  readonly _output: Output;
  safeParseAsync(value: unknown): Promise<
    | { success: true; data: Output }
    | {
        success: false;
        error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
      }
  >;
}

export interface WebhookEvent<Payload = unknown> {
  /** ID given by the sender, to display and to search. */
  id: string;
  /**
   * Identifies the event, across all your webhooks. Use it as the idempotency key of
   * what the handler does.
   */
  key: string;
  type: string;
  /** The whole body, as returned by the schema if there is one. */
  payload: Payload;
  /** When it was signed, if the sender says so. */
  timestamp?: Date;
  headers: Headers;
}

/**
 * Throw to have the event sent again. May return a `Response` for senders that
 * expect something in particular.
 */
export type WebhookHandler<Payload> = (event: WebhookEvent<Payload>) => unknown;

export interface WebhookListener {
  readonly type: string;
  readonly schema?: WebhookSchema;
  readonly handler: WebhookHandler<any>;
}

/**
 * Handles one type of event, or with `"*"` all those that have no handler.
 *
 * @example
 * on("invoice.paid", InvoicePaid, async ({ payload }) => { ... })
 */
export function on(type: string, handler: WebhookHandler<unknown>): WebhookListener;
export function on<Output>(
  type: string,
  schema: WebhookSchema<Output>,
  handler: WebhookHandler<Output>,
): WebhookListener;
export function on(
  type: string,
  ...args: [WebhookHandler<any>] | [WebhookSchema, WebhookHandler<any>]
): WebhookListener {
  return args.length === 1
    ? { type, handler: args[0] }
    : { type, schema: args[0], handler: args[1] };
}

type EventInfo = Omit<WebhookEvent, "payload" | "headers">;

/** What happened to a request. It never contains the body or the signature. */
export type WebhookLog =
  | { type: "processed"; webhook: string; event: EventInfo; durationMs: number }
  /** Already handled: nothing was done. */
  | { type: "duplicate"; webhook: string; event: EventInfo }
  /** Being handled by another request. The sender is asked to try again. */
  | { type: "busy"; webhook: string; event: EventInfo }
  /** No handler for this type. */
  | { type: "ignored"; webhook: string; event: EventInfo }
  /** Not trusted, or not readable. */
  | { type: "rejected"; webhook: string; reason: VerificationFailure | "too_large" }
  /** Refused by the schema. */
  | { type: "invalid"; webhook: string; event: EventInfo; issues: string[] }
  | { type: "failed"; webhook: string; event: EventInfo; durationMs: number; error: unknown };

export interface WebhookOptions {
  /** Unique among your webhooks, e.g. `"stripe"`. Do not change it afterwards. */
  name: string;
  /** How to check the signature, e.g. `stripe({ secret })`. */
  verifier: WebhookVerifier;
  /** Remembers the events, against replays and repetitions. */
  store: WebhookStore;
  events: ReadonlyArray<WebhookListener>;
  /** How long handled events are remembered. Defaults to `"7d"`. */
  retention?: Duration;
  /**
   * Must be longer than any handler. If the process disappears, the event can be
   * handled again after this time. Defaults to `"5m"`.
   */
  lease?: Duration;
  /** Larger bodies are refused. Defaults to 5 MB. */
  maxBodyBytes?: number;
  /** Runs around each handler. Must call `run` once and let its errors through. */
  wrap?: (event: WebhookEvent, run: () => Promise<void>) => Promise<unknown>;
  /** For logs and metrics. Defaults to the console, for what goes wrong. */
  onEvent?: (log: WebhookLog) => unknown;
  /** Problems with the settings, the store or the callbacks. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
}

/** Returns undefined if the body is too large, null if it is not UTF-8. */
async function readBody(req: Request, maxBytes: number): Promise<string | undefined | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return undefined;
  if (!req.body) return "";
  // Not `req.text()`: it hides invalid characters, and reads everything.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reader = req.body.getReader();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (!done) {
      size += value.byteLength;
      if (size > maxBytes) {
        reader.cancel().catch(() => {});
        return undefined;
      }
    }
    try {
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
    } catch {
      return null;
    }
    if (done) return text;
  }
}

/**
 * Creates the Route Handler of a webhook. Each event is verified, checked against its
 * schema and handled once.
 *
 * @example
 * export const POST = createWebhook({
 *   name: "stripe",
 *   verifier: stripe({ secret: process.env.STRIPE_WEBHOOK_SECRET }),
 *   store: new PostgresWebhookStore({ client: pool }),
 *   events: [on("invoice.paid", InvoicePaid, async ({ payload }) => { ... })],
 * });
 */
export function createWebhook(options: WebhookOptions): (req: Request) => Promise<Response> {
  const { name, verifier, store, maxBodyBytes = 5 * 1024 * 1024 } = options;
  const wrap = options.wrap ?? ((_event, run) => run());
  if (!/^[\w.-]{1,50}$/.test(name)) {
    throw new Error("createWebhook: name must have 1 to 50 letters, digits, dots or dashes.");
  }
  const leaseMs = toMs(options.lease ?? "5m", "createWebhook.lease");
  const retentionMs = toMs(options.retention ?? "7d", "createWebhook.retention");
  if (leaseMs === 0) throw new Error("createWebhook: lease must be longer than 0.");
  // A request can be signed up to `tolerance` in the future, then lives as long again.
  if (retentionMs === 0 || retentionMs < 2 * (verifier.toleranceMs ?? 0)) {
    throw new Error(
      "createWebhook: retention must be at least twice the tolerance of the verifier, " +
        "or requests could be replayed.",
    );
  }
  const listeners = new Map<string, WebhookListener>();
  for (const listener of options.events) {
    if (listeners.has(listener.type)) {
      throw new Error(`createWebhook: two handlers for "${listener.type}".`);
    }
    listeners.set(listener.type, listener);
  }
  let purgedAt = 0;

  function reportError(error: unknown): void {
    try {
      if (options.onError) options.onError(error);
      else console.error("[webhooks]", error);
    } catch {
      // Nowhere left to report to.
    }
  }

  async function log(entry: WebhookLog): Promise<void> {
    try {
      if (options.onEvent) await options.onEvent(entry);
      else if (entry.type === "rejected") {
        console.warn(`[webhooks] ${name}: request rejected (${entry.reason}).`);
      } else if (entry.type === "invalid") {
        const { id, type } = entry.event;
        console.error(`[webhooks] ${name}: invalid "${type}" (${id}):`, entry.issues.join("; "));
      } else if (entry.type === "failed") {
        const { id, type } = entry.event;
        console.error(`[webhooks] ${name}: "${type}" (${id}) failed.`, entry.error);
      }
    } catch (error) {
      reportError(error);
    }
  }

  const refuse = (status: number, error: string, headers?: HeadersInit) =>
    Response.json({ error }, { status, headers });
  const accept = () => Response.json({ received: true });

  async function reject(reason: VerificationFailure | "too_large"): Promise<Response> {
    await log({ type: "rejected", webhook: name, reason });
    if (reason === "too_large") return refuse(413, "The body is too large");
    if (reason === "invalid_body") return refuse(400, "The body is not valid");
    // Does not tell which check failed.
    return refuse(401, "The signature is not valid");
  }

  async function release(key: string, token: string): Promise<void> {
    await store.release(key, token).catch(reportError);
  }

  /** The event was handled: worth a few tries, or it could be handled again. */
  async function complete(key: string, token: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        if (!(await store.complete(key, token, retentionMs))) {
          reportError(
            new Error(`${name}: a handler lasted longer than the lease, and its event ran twice.`),
          );
        }
        break;
      } catch (error) {
        reportError(error);
        if (attempt === 3) return;
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
    if (store.purge && Date.now() - purgedAt >= PURGE_INTERVAL_MS) {
      purgedAt = Date.now();
      await store.purge().catch(reportError);
    }
  }

  return async function handle(req: Request): Promise<Response> {
    let verified: VerifiedWebhook;
    try {
      if (req.bodyUsed) throw new Error(`${name}: the body was read before the webhook.`);
      const body = await readBody(req, maxBodyBytes);
      if (body === undefined) return await reject("too_large");
      if (body === null) return await reject("invalid_body");
      verified = await verifier.verify({ headers: req.headers, body });
    } catch (error) {
      if (isVerificationError(error)) return reject(error.reason);
      reportError(error);
      return refuse(500, "The webhook could not be read");
    }

    const { id, type, timestamp } = verified;
    // Short and printable, whatever the sender uses.
    const unique = /^[\x21-\x7e]{1,200}$/.test(verified.key)
      ? verified.key
      : `sha256-${await sha256(verified.key)}`;
    const key = `${name}:${unique}`;
    const info: EventInfo = { id, key, type, ...(timestamp ? { timestamp } : {}) };

    const listener = listeners.get(type) ?? listeners.get("*");
    if (!listener) {
      await log({ type: "ignored", webhook: name, event: info });
      return accept();
    }

    const token = crypto.randomUUID();
    let state: Awaited<ReturnType<WebhookStore["claim"]>>;
    try {
      state = await store.claim(key, token, leaseMs);
    } catch (error) {
      reportError(error);
      return refuse(503, "Try again later", { "retry-after": "60" });
    }
    if (state === "done") {
      await log({ type: "duplicate", webhook: name, event: info });
      return accept();
    }
    if (state === "processing") {
      // Not a success: if the other request fails, the event must come back.
      await log({ type: "busy", webhook: name, event: info });
      return refuse(409, "This event is being handled", { "retry-after": "60" });
    }

    const started = Date.now();
    let response: Response | undefined;
    try {
      let { payload } = verified;
      if (listener.schema) {
        const result = await listener.schema.safeParseAsync(payload);
        if (!result.success) {
          await release(key, token);
          const issues = result.error.issues.map(({ path, message }) =>
            path.length > 0 ? `${path.map(String).join(".")}: ${message}` : message,
          );
          await log({ type: "invalid", webhook: name, event: info, issues });
          return refuse(422, "The body is not as expected");
        }
        payload = result.data;
      }
      const event: WebhookEvent = { ...info, payload, headers: req.headers };
      await wrap(event, async () => {
        const returned = await listener.handler(event);
        if (returned instanceof Response) response = returned;
        if (response && response.status >= 400) {
          throw new Error(`The handler answered with status ${response.status}.`);
        }
      });
    } catch (error) {
      await release(key, token);
      const durationMs = Date.now() - started;
      await log({ type: "failed", webhook: name, event: info, durationMs, error });
      return response ?? refuse(500, "The event could not be handled");
    }

    await complete(key, token);
    const durationMs = Date.now() - started;
    await log({ type: "processed", webhook: name, event: info, durationMs });
    return response ?? accept();
  };
}

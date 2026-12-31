// ---------------------------------------------------------------------------
// Audit entry — the canonical log shape
// ---------------------------------------------------------------------------

/**
 * The actor who performed the action.
 * All fields are optional so the package works both pre- and post-auth.
 */
export interface AuditActor {
  /** User ID (from session, JWT sub, etc.) */
  id?: string;
  /**
   * What kind of actor this is. Use `"system"` for cron jobs and migrations and
   * `"anonymous"` for unauthenticated requests: both satisfy `requireActor`
   * without an `id`.
   */
  type?: "user" | "service" | "system" | "anonymous";
  /** Human-readable identifier (email, username). Will be masked if in sensitiveFields. */
  name?: string;
  /** Role or type of actor (e.g. "admin", "service-account"). */
  role?: string;
  /** Tenant / organisation the actor was acting in. */
  tenantId?: string;
  /** The real person behind the action when support staff impersonates a user. */
  impersonatedBy?: { id: string; name?: string; role?: string };
  /** Client IP address. */
  ip?: string;
  /** User-Agent string. */
  userAgent?: string;
}

/**
 * The resource that was affected by the action.
 */
export interface AuditResource {
  /** Resource type, e.g. "user", "project", "invoice". */
  type: string;
  /** Resource identifier. */
  id?: string;
  /** Human-readable label for the resource. */
  label?: string;
}

/** One field that differs between the `before` and `after` states. */
export interface AuditChange {
  /** Dot-separated path of the field, e.g. `"address.city"`. */
  path: string;
  op: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}

/** Snapshots of a resource before and after the action. */
export interface AuditSnapshots {
  /** State before the action; `null` or omitted for a creation. */
  before?: unknown;
  /** State after the action; `null` or omitted for a deletion. */
  after?: unknown;
}

/** Signature linking an entry to the previous one of the same chain. */
export interface AuditIntegrity {
  alg: "HMAC-SHA256";
  /** Identifies the signing key, for rotation. */
  keyId?: string;
  /** One chain per logger instance and retention period. */
  chainId: string;
  /** Position in the chain, starting at 1. */
  seq: number;
  /** Hash of the previous entry of the chain, `null` for the first one. */
  prevHash: string | null;
  /** HMAC of the whole entry, `integrity` included (without this field). */
  hash: string;
}

interface AuditEntryBase {
  /** Unique event ID. Generated if omitted. */
  id?: string;
  /** ISO 8601 timestamp. Auto-populated if omitted. */
  timestamp?: string;
  /** Dot-separated action name, e.g. "user.create", "invoice.delete". */
  action: string;
  /** Who performed the action. */
  actor?: AuditActor;
  /** What was affected. */
  resource?: AuditResource;
  /** Outcome of the action. */
  status?: "success" | "failure" | "attempt";
  /** Arbitrary structured metadata. PII fields will be masked before transport. */
  payload?: Record<string, unknown>;
  /** Service or application name — populated from createAuditLog options. */
  service?: string;
  /** Links every event of one business operation, across requests and services. */
  correlationId?: string;
  /** Distributed trace ID (W3C / OpenTelemetry), for linking with APM traces. */
  traceId?: string;
  /** Span ID within the trace. */
  spanId?: string;
  /** Any extra fields. */
  [key: string]: unknown;
}

/** What callers pass to `audit.log()`. */
export interface AuditEntryInput extends AuditEntryBase {
  /**
   * Either `{ before, after }` snapshots, from which only the differing fields
   * are recorded, or a ready-made list of changes.
   */
  changes?: AuditSnapshots | AuditChange[];
}

/**
 * A finalized audit log entry, as received by transports: masked, JSON-safe
 * and deeply frozen.
 */
export interface AuditEntry extends AuditEntryBase {
  /** Fields modified by the action. */
  changes?: AuditChange[];
  /** ISO 8601 date after which the entry may be purged. Set by `retention`. */
  expiresAt?: string;
  /** Tamper-evidence signature. Set by the `integrity` option. */
  integrity?: AuditIntegrity;
}

/** Values shared by every entry of a request or job. */
export interface AuditContext {
  actor?: AuditActor;
  correlationId?: string;
  traceId?: string;
  spanId?: string;
}

// ---------------------------------------------------------------------------
// Transport interface
// ---------------------------------------------------------------------------

/**
 * A transport receives a finalized, masked AuditEntry and persists it.
 * Implement this interface to add custom destinations (Axiom, Datadog, etc.)
 *
 * Entries are frozen: copy them (`{ ...entry }`) if you need another shape.
 */
export interface AuditTransport {
  send(entry: AuditEntry): Promise<void>;
  /** Writes several entries at once, all or nothing. Used by `QueueTransport`. */
  sendBatch?(entries: readonly AuditEntry[]): Promise<void>;
  /** Resolves once every accepted entry has been attempted. */
  flush?(): Promise<void>;
  /** Flushes, then refuses new entries. */
  close?(): Promise<void>;
  /** Deletes the entries whose `expiresAt` is before `now`; returns how many. */
  purgeExpired?(now: Date): Promise<number>;
}

// ---------------------------------------------------------------------------
// createAuditLog options
// ---------------------------------------------------------------------------

export interface AuditMaskingOptions {
  /**
   * Redact well-known secret fields (`password`, `accessToken`, `apiKey`,
   * `cookie`, `cardNumber`, `ssn`...) without having to list them.
   * Defaults to `true`.
   */
  defaults?: boolean;
  /**
   * Redact secrets recognised by their format inside any string: JWTs, bearer
   * tokens, private keys, provider API keys, card numbers, URL credentials.
   * Defaults to `true`.
   */
  detectValues?: boolean;
  /** Field names that `defaults` must leave alone, e.g. `["resetToken"]`. */
  allowFields?: string[];
}

export interface AuditRetentionRule {
  /** Exact action, or a prefix ending with `*`, e.g. `"auth.*"`. */
  action: string;
  /** Days to keep matching entries; `null` keeps them forever. */
  days: number | null;
}

export interface AuditRetentionOptions {
  /** Days to keep entries that match no rule; `null` keeps them forever. */
  days: number | null;
  /** Per-action overrides. The first matching rule wins. */
  rules?: AuditRetentionRule[];
}

export interface AuditIntegrityOptions {
  /**
   * HMAC key, at least 32 characters. Keep it out of the database that stores
   * the entries: whoever holds it can re-sign modified entries.
   */
  secret: string;
  /** Name of the key, stored with each entry so that keys can be rotated. */
  keyId?: string;
}

/** Details passed to `onError`. */
export interface AuditErrorContext {
  /** The entry concerned, already masked. Absent if it could not be built. */
  entry?: AuditEntry;
  /** The transport that failed, if the failure comes from one. */
  transport?: AuditTransport;
}

export interface CreateAuditLogOptions {
  /** Service / application name added to every entry. */
  serviceName?: string;
  /**
   * One or more transports that receive completed entries.
   * Entries are sent to all transports in parallel.
   */
  transports: AuditTransport[];
  /**
   * Field names whose values will be replaced with the string `"[REDACTED]"`
   * before the entry is sent to any transport, in addition to the built-in
   * list of secrets (see `masking`).
   *
   * The check ignores case and separators (`creditCard` matches
   * `credit_card`) and applies recursively to `payload`, `actor`, `changes`
   * and extra fields.
   *
   * @example ["email", "phone", "birthDate"]
   */
  sensitiveFields?: string[];
  /** Tunes automatic masking. */
  masking?: AuditMaskingOptions;
  /**
   * Resolves the actor and correlation/trace IDs of the current request.
   * Values given to `log()` take precedence. If it throws, the error is
   * reported and the entry is still recorded, without context.
   */
  context?: () => AuditContext | Promise<AuditContext>;
  /**
   * Refuse entries that do not identify their actor (an `id`, or the type
   * `"system"` or `"anonymous"`). With `silent: true` the problem is reported
   * to `onError` and the entry is recorded anyway.
   * Defaults to `false`.
   */
  requireActor?: boolean;
  /** Sets `expiresAt` on entries; delete them with `audit.purgeExpired()`. */
  retention?: AuditRetentionOptions;
  /** Signs and chains entries so that `verifyAuditTrail` can detect tampering. */
  integrity?: AuditIntegrityOptions;
  /**
   * When true, logging failures are reported to `onError` rather than thrown.
   * Useful in production to ensure a logging failure never breaks the main
   * request path.
   * Defaults to `false`.
   */
  silent?: boolean;
  /**
   * Called for every failure. When omitted, failures hidden by `silent` are
   * written to `console.error`.
   */
  onError?: (error: unknown, context: AuditErrorContext) => void;
  /**
   * Default status applied when none is provided per-entry.
   * Defaults to `"success"`.
   */
  defaultStatus?: AuditEntry["status"];
}

// ---------------------------------------------------------------------------
// The logger returned by createAuditLog
// ---------------------------------------------------------------------------

export interface AuditLogger {
  /**
   * Log an audit entry. Sends to all configured transports in parallel.
   *
   * @example
   * await audit.log({
   *   action: "user.update",
   *   actor: { id: session.user.id },
   *   resource: { type: "user", id: targetUserId },
   *   changes: { before, after },
   * });
   */
  log(entry: AuditEntryInput): Promise<void>;
  /** A logger with preset context, sharing transports and signature chain. */
  child(context: AuditContext): AuditLogger;
  /** Resolves once pending entries, queued ones included, have been attempted. */
  flush(): Promise<void>;
  /** Flushes and closes the transports. Call it on shutdown. */
  close(): Promise<void>;
  /** Deletes expired entries in the transports that support it. */
  purgeExpired(now?: Date): Promise<number>;
}

import { collectDifferences } from "./changes";
import { IntegritySigner } from "./integrity";
import { Masker, maskPlainEntry } from "./masking";
import { createRetentionPolicy, expirationDate } from "./retention";
import { deepFreeze, toPlain } from "./sanitize";
import type {
  AuditActor,
  AuditChange,
  AuditContext,
  AuditEntry,
  AuditEntryInput,
  AuditErrorContext,
  AuditLogger,
  CreateAuditLogOptions,
} from "./types";

type PlainObject = Record<string, unknown>;

function isObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Completes an actor with the ambient one. When they are different people, only
 * the network details carry over: the role or tenant of one must never be
 * attributed to the other.
 */
function mergeActor(ambient?: AuditActor, explicit?: AuditActor): AuditActor | undefined {
  if (!ambient || !explicit) return explicit ?? ambient;
  const identifies = explicit.id !== undefined || explicit.type !== undefined;
  if (!identifies || (explicit.id !== undefined && explicit.id === ambient.id)) {
    return { ...ambient, ...explicit };
  }
  const { ip, userAgent } = ambient;
  return {
    ...(ip !== undefined ? { ip } : {}),
    ...(userAgent !== undefined ? { userAgent } : {}),
    ...explicit,
  };
}

function mergeContext(ambient: AuditContext, explicit: AuditContext): AuditContext {
  const actor = mergeActor(ambient.actor, explicit.actor);
  return { ...ambient, ...explicit, ...(actor ? { actor } : {}) };
}

function isIdentified(actor: unknown): boolean {
  if (!isObject(actor)) return false;
  const { id, type } = actor;
  return (typeof id === "string" && id !== "") || type === "system" || type === "anonymous";
}

function buildChanges(changes: unknown, masker: Masker): AuditChange[] | undefined {
  if (Array.isArray(changes)) {
    return changes
      .filter(isObject)
      .map((change) => masker.maskChange(change as unknown as AuditChange));
  }
  if (!isObject(changes)) return undefined;
  return collectDifferences(changes.before, changes.after).map(({ keys, change }) =>
    masker.maskChange(change, keys),
  );
}

/**
 * Creates a configured audit logger.
 *
 * @example
 * ```ts
 * import { createAuditLog, ConsoleTransport, PrismaTransport } from "@nx-safe-suite/audit-log";
 *
 * export const audit = createAuditLog({
 *   serviceName: "my-saas-app",
 *   transports: [
 *     new ConsoleTransport({ pretty: true }),
 *     new PrismaTransport({ model: db.auditLog }),
 *   ],
 *   sensitiveFields: ["email", "phone"],
 * });
 *
 * // In a Server Action:
 * await audit.log({
 *   action: "user.delete",
 *   actor: { id: session.user.id },
 *   resource: { type: "user", id: targetId },
 *   status: "success",
 * });
 * ```
 */
export function createAuditLog(opts: CreateAuditLogOptions): AuditLogger {
  const {
    serviceName,
    transports,
    sensitiveFields = [],
    masking,
    context: resolveContext,
    requireActor = false,
    retention,
    integrity,
    silent = false,
    onError,
    defaultStatus = "success",
  } = opts;

  if (transports.length === 0) {
    throw new Error(
      "createAuditLog: at least one transport is required. " +
        "Pass e.g. `transports: [new ConsoleTransport()]`.",
    );
  }

  const masker = new Masker(sensitiveFields, masking);
  const retentionFor = retention ? createRetentionPolicy(retention) : undefined;
  const signer = integrity ? new IntegritySigner(integrity) : undefined;
  const pending = new Set<Promise<void>>();

  /** `hidden` errors are not thrown to the caller, so they must show up somewhere. */
  function report(error: unknown, hidden: boolean, context: AuditErrorContext = {}): void {
    try {
      if (onError) {
        onError(error, context);
      } else if (hidden) {
        const { entry } = context;
        const label = entry ? ` (action "${entry.action}", id ${entry.id})` : "";
        console.error(`[audit-log] ${messageOf(error)}${label}`);
      }
    } catch {
      // A faulty error handler must not break the caller.
    }
  }

  async function ambientContext(): Promise<AuditContext> {
    if (!resolveContext) return {};
    try {
      return (toPlain(await resolveContext()) ?? {}) as AuditContext;
    } catch (error) {
      report(new Error(`audit context could not be resolved: ${messageOf(error)}`), true);
      return {};
    }
  }

  async function buildEntry(
    input: PlainObject,
    preset: AuditContext,
    now: Date,
  ): Promise<AuditEntry> {
    const context = mergeContext(await ambientContext(), preset);
    // `integrity` is ours: callers cannot provide one.
    const { changes, integrity: _ignored, ...fields } = input;
    const merged: PlainObject = {
      ...fields,
      ...mergeContext(context, fields as AuditContext),
    };

    const problems: string[] = [];
    if (requireActor && !isIdentified(merged.actor)) {
      problems.push(`audit entry "${String(merged.action)}" does not identify its actor`);
    }
    let date = now;
    if (merged.timestamp !== undefined && merged.timestamp !== null) {
      const given = new Date(merged.timestamp as string);
      if (Number.isNaN(given.getTime())) problems.push("audit entry has an invalid timestamp");
      else date = given;
    }
    if (problems.length > 0 && !silent) throw new Error(problems.join("; "));

    const timestamp = date.toISOString();
    const differences = buildChanges(changes, masker);
    const entry: PlainObject = maskPlainEntry(
      {
        ...merged,
        id: merged.id ?? crypto.randomUUID(),
        timestamp,
        status: merged.status ?? defaultStatus,
        ...(serviceName ? { service: serviceName } : {}),
        ...(differences ? { changes: differences } : {}),
      },
      masker,
    );

    const days = retentionFor?.(String(entry.action));
    if (days !== undefined) {
      delete entry.expiresAt;
      if (days !== null) entry.expiresAt = expirationDate(timestamp, days);
    } else if (typeof entry.expiresAt === "string") {
      // Same format as what a DateTime column gives back, or signatures differ.
      const given = new Date(entry.expiresAt);
      if (!Number.isNaN(given.getTime())) entry.expiresAt = given.toISOString();
    }
    // One chain per retention period: purging then only ever removes the start
    // of a chain, which verification can tell apart from a removed entry.
    if (signer) entry.integrity = await signer.sign(entry, String(days));

    const result = deepFreeze(entry) as AuditEntry;
    for (const problem of problems) report(new Error(problem), true, { entry: result });
    return result;
  }

  async function record(input: PlainObject, preset: AuditContext, now: Date): Promise<void> {
    let entry: AuditEntry;
    try {
      entry = await buildEntry(input, preset, now);
    } catch (error) {
      report(error, silent);
      if (silent) return;
      throw error;
    }

    const results = await Promise.allSettled(
      // `async` turns a synchronous throw into a rejection like any other.
      transports.map(async (transport) => transport.send(entry)),
    );
    const reasons: string[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled") return;
      reasons.push(messageOf(result.reason));
      report(result.reason, silent, { entry, transport: transports[index] });
    });
    if (reasons.length > 0 && !silent) {
      throw new Error(`${reasons.length} audit transport(s) failed: ${reasons.join("; ")}`);
    }
  }

  async function settlePending(): Promise<void> {
    while (pending.size > 0) await Promise.allSettled([...pending]);
  }

  async function forEachTransport(method: "flush" | "close"): Promise<void> {
    await settlePending();
    const results = await Promise.allSettled(
      transports.map(async (transport) =>
        method === "close" && !transport.close ? transport.flush?.() : transport[method]?.(),
      ),
    );
    const reasons: string[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled") return;
      reasons.push(messageOf(result.reason));
      report(result.reason, silent, { transport: transports[index] });
    });
    if (reasons.length > 0 && !silent) {
      throw new Error(`audit ${method} failed: ${reasons.join("; ")}`);
    }
  }

  function createLogger(preset: AuditContext): AuditLogger {
    return {
      async log(entry: AuditEntryInput): Promise<void> {
        // Copied before anything asynchronous: later mutations by the caller
        // must not alter what is recorded.
        const operation = record(toPlain(entry) as PlainObject, preset, new Date());
        pending.add(operation);
        try {
          await operation;
        } finally {
          pending.delete(operation);
        }
      },
      child: (context) =>
        createLogger(mergeContext(preset, (toPlain(context) ?? {}) as AuditContext)),
      flush: () => forEachTransport("flush"),
      close: () => forEachTransport("close"),
      async purgeExpired(now = new Date()): Promise<number> {
        const capable = transports.filter((transport) => transport.purgeExpired);
        if (capable.length === 0) {
          throw new Error("purgeExpired: none of the audit transports supports purging.");
        }
        const counts = await Promise.all(
          capable.map(async (transport) => (await transport.purgeExpired?.(now)) ?? 0),
        );
        return counts.reduce((total, count) => total + count, 0);
      },
    };
  }

  return createLogger({});
}

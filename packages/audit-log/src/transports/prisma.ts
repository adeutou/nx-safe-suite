import type { AuditEntry, AuditTransport } from "../types";

/**
 * Minimal Prisma model delegate interface.
 * Compatible with any Prisma model that has a `create` method.
 * The exact field names are configurable via `mapEntry`.
 * `createMany` is needed for `batch`, `deleteMany` for `purgeExpired`.
 */
export interface PrismaModelDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
  // `any`: generated delegates only accept their exact columns here.
  createMany?(args: { data: any }): Promise<unknown>;
  deleteMany?(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
}

export interface PrismaTransportOptions {
  /**
   * The Prisma model delegate to write to.
   * @example { client: db.auditLog }
   */
  model: PrismaModelDelegate;
  /**
   * Transform an AuditEntry into the shape expected by your Prisma model.
   * Defaults to spreading the entire entry as-is, which works when your
   * table columns match the AuditEntry field names exactly.
   *
   * Use this when your schema uses different column names or needs extra
   * fields (e.g. a `createdById` FK derived from `actor.id`).
   *
   * @example
   * mapEntry: (entry) => ({
   *   action: entry.action,
   *   actorId: entry.actor?.id,
   *   resourceType: entry.resource?.type,
   *   resourceId: entry.resource?.id,
   *   payload: entry.payload,
   *   timestamp: new Date(entry.timestamp!),
   * })
   */
  mapEntry?: (entry: AuditEntry) => Record<string, unknown>;
  /**
   * Whether the default mapping writes the generated entry `id`, which requires
   * a string ID column. Always done for signed entries, whose `id` is part of
   * the signature.
   * Defaults to `false`: the database generates the ID.
   */
  includeId?: boolean;
  /**
   * When wrapped in a `QueueTransport`, write each batch with `createMany`.
   * `mapEntry` must then return plain columns, without nested relations.
   * Defaults to `false`.
   */
  batch?: boolean;
  /**
   * `DateTime` column compared by `purgeExpired`.
   * Defaults to `"expiresAt"`.
   */
  expiresAtField?: string;
}

function toJson(value: unknown): unknown {
  return value ? JSON.parse(JSON.stringify(value)) : undefined;
}

function defaultMapEntry(entry: AuditEntry, includeId: boolean): Record<string, unknown> {
  const { id, ...fields } = entry;
  return {
    ...fields,
    ...(includeId || entry.integrity ? { id } : {}),
    // Ensure timestamp is a Date object for Prisma DateTime fields
    timestamp: entry.timestamp ? new Date(entry.timestamp) : new Date(),
    // Stringify nested objects so they map to Json columns without issues
    actor: toJson(entry.actor),
    resource: toJson(entry.resource),
    payload: toJson(entry.payload),
    // Optional features: absent from tables that do not use them
    ...(entry.changes ? { changes: toJson(entry.changes) } : {}),
    ...(entry.integrity ? { integrity: toJson(entry.integrity) } : {}),
    ...(entry.expiresAt ? { expiresAt: new Date(entry.expiresAt) } : {}),
  };
}

/**
 * Persists audit entries to a database via Prisma.
 *
 * @example
 * new PrismaTransport({ model: db.auditLog })
 *
 * @example
 * new PrismaTransport({
 *   model: db.auditLog,
 *   mapEntry: (entry) => ({
 *     action: entry.action,
 *     actorId: entry.actor?.id ?? null,
 *     metadata: entry.payload ?? {},
 *     occurredAt: new Date(entry.timestamp!),
 *   }),
 * })
 */
export class PrismaTransport implements AuditTransport {
  private readonly model: PrismaModelDelegate;
  private readonly mapEntry: (entry: AuditEntry) => Record<string, unknown>;
  private readonly expiresAtField: string;
  readonly sendBatch?: (entries: readonly AuditEntry[]) => Promise<void>;

  constructor(opts: PrismaTransportOptions) {
    const { model, includeId = false } = opts;
    this.model = model;
    this.mapEntry = opts.mapEntry ?? ((entry) => defaultMapEntry(entry, includeId));
    this.expiresAtField = opts.expiresAtField ?? "expiresAt";
    if (opts.batch) {
      if (!model.createMany) {
        throw new Error("PrismaTransport: `batch` requires a model with `createMany`.");
      }
      this.sendBatch = async (entries) => {
        await model.createMany?.({ data: entries.map((entry) => this.mapEntry(entry)) });
      };
    }
  }

  async send(entry: AuditEntry): Promise<void> {
    await this.model.create({ data: this.mapEntry(entry) });
  }

  async purgeExpired(now: Date): Promise<number> {
    if (!this.model.deleteMany) {
      throw new Error("PrismaTransport: purging requires a model with `deleteMany`.");
    }
    const { count } = await this.model.deleteMany({
      where: { [this.expiresAtField]: { lt: now } },
    });
    return count;
  }
}

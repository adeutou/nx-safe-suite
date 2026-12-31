/**
 * @nx-safe-suite/audit-log
 * Structured, GDPR-friendly audit logging for Next.js with pluggable
 * transports (Console, HTTP webhook, Prisma, background queue).
 *
 * @packageDocumentation
 */

import { version } from "../package.json";

export { createAuditLog } from "./audit";
export { maskSensitiveFields, maskEntry } from "./masking";
export { diffChanges } from "./changes";
export { auditContextFromHeaders, parseTraceparent } from "./context";
export { verifyAuditTrail } from "./integrity";

// Transports
export { ConsoleTransport } from "./transports/console";
export { HttpTransport } from "./transports/http";
export { PrismaTransport } from "./transports/prisma";
export { QueueTransport } from "./transports/queue";

// Types
export type {
  AuditEntry,
  AuditEntryInput,
  AuditActor,
  AuditChange,
  AuditSnapshots,
  AuditContext,
  AuditIntegrity,
  AuditResource,
  AuditTransport,
  AuditLogger,
  AuditMaskingOptions,
  AuditRetentionOptions,
  AuditRetentionRule,
  AuditIntegrityOptions,
  AuditErrorContext,
  CreateAuditLogOptions,
} from "./types";

export type { AuditHeadersOptions, HeadersLike } from "./context";
export type {
  AuditChainSummary,
  AuditTrailIssue,
  AuditTrailReport,
  VerifyAuditTrailOptions,
} from "./integrity";

export type { ConsoleTransportOptions } from "./transports/console";
export type { HttpTransportOptions } from "./transports/http";
export type { PrismaTransportOptions, PrismaModelDelegate } from "./transports/prisma";
export type { QueueTransportOptions } from "./transports/queue";

/** Version of this package, taken from package.json at build time. */
export const VERSION: string = version;

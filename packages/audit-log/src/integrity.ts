import { canonicalJson, toPlain } from "./sanitize";
import type { AuditEntry, AuditIntegrity, AuditIntegrityOptions } from "./types";

const MIN_SECRET_LENGTH = 32;

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/**
 * Hashes an entry independently of key order and of what a database round trip
 * changes: `Date` instead of ISO strings, `null` for absent columns.
 */
async function hashEntry(
  key: CryptoKey,
  entry: Record<string, unknown>,
  integrity: Omit<AuditIntegrity, "hash">,
): Promise<string> {
  const signed: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(entry)) {
    if (value !== null && value !== undefined) signed[name] = value;
  }
  signed.integrity = integrity;
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(canonicalJson(signed)),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

interface ChainState {
  id: string;
  seq: number;
  prevHash: string | null;
  /** Serialises signatures, so that each one sees the previous hash. */
  tail: Promise<unknown>;
}

/** Signs entries and links each one to the previous one. */
export class IntegritySigner {
  private readonly key: Promise<CryptoKey>;
  private readonly keyId: string | undefined;
  private readonly chains = new Map<string, ChainState>();

  constructor(options: AuditIntegrityOptions) {
    if (typeof options.secret !== "string" || options.secret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `createAuditLog: integrity.secret must be at least ${MIN_SECRET_LENGTH} characters long. ` +
          "Generate one with `openssl rand -base64 32`.",
      );
    }
    this.key = importKey(options.secret);
    // Reported by sign(); avoids an unhandled rejection before the first entry.
    this.key.catch(() => undefined);
    this.keyId = options.keyId;
  }

  /** `chainKey` separates entries that will not be purged at the same time. */
  sign(entry: Record<string, unknown>, chainKey: string): Promise<AuditIntegrity> {
    let chain = this.chains.get(chainKey);
    if (!chain) {
      chain = { id: crypto.randomUUID(), seq: 0, prevHash: null, tail: Promise.resolve() };
      this.chains.set(chainKey, chain);
    }
    const state = chain;
    const signed = state.tail.then(async () => {
      const link: Omit<AuditIntegrity, "hash"> = {
        alg: "HMAC-SHA256",
        ...(this.keyId !== undefined ? { keyId: this.keyId } : {}),
        chainId: state.id,
        seq: state.seq + 1,
        prevHash: state.prevHash,
      };
      const hash = await hashEntry(await this.key, entry, link);
      state.seq = link.seq;
      state.prevHash = hash;
      return { ...link, hash };
    });
    state.tail = signed.catch(() => undefined);
    return signed;
  }
}

export interface AuditTrailIssue {
  /**
   * - `modified`: the content does not match its signature.
   * - `missing`: one or more entries are absent just before this one.
   * - `duplicate`: this position of the chain appears more than once.
   * - `broken-link`: the entry does not follow the previous one.
   * - `unsigned`: the entry has no valid `integrity` field.
   * - `unknown-key`: no secret was given for the entry's `keyId`.
   */
  type: "modified" | "missing" | "duplicate" | "broken-link" | "unsigned" | "unknown-key";
  entryId?: string;
  chainId?: string;
  seq?: number;
}

export interface AuditChainSummary {
  chainId: string;
  /** Greater than 1 when the start of the chain was purged, or removed. */
  firstSeq: number;
  /** Compare it with an external copy to detect removed recent entries. */
  lastSeq: number;
  lastHash: string;
  count: number;
}

export interface AuditTrailReport {
  valid: boolean;
  issues: AuditTrailIssue[];
  chains: AuditChainSummary[];
}

export interface VerifyAuditTrailOptions {
  /** The signing secret, or one secret per `keyId` after a rotation. */
  secret: string | Record<string, string>;
}

function readIntegrity(value: unknown): AuditIntegrity | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { alg, keyId, chainId, seq, prevHash, hash } = value as Record<string, unknown>;
  const wellFormed =
    alg === "HMAC-SHA256" &&
    (keyId === undefined || typeof keyId === "string") &&
    typeof chainId === "string" &&
    Number.isInteger(seq) &&
    (seq as number) >= 1 &&
    (prevHash === null || typeof prevHash === "string") &&
    typeof hash === "string";
  return wellFormed ? (value as AuditIntegrity) : undefined;
}

/**
 * Checks signed entries, in any order. Entries must have the shape in which
 * transports received them: if your table uses other columns, map rows back.
 *
 * Detects entries that were modified, forged, reordered, duplicated or removed
 * from the middle of a chain. Removing the start of a chain looks like a purge
 * (`firstSeq > 1`), and removing its end or a whole chain leaves no trace in the
 * remaining entries: compare `chains` with an external copy to detect those.
 */
export async function verifyAuditTrail(
  entries: ReadonlyArray<AuditEntry | Record<string, unknown>>,
  options: VerifyAuditTrailOptions,
): Promise<AuditTrailReport> {
  const issues: AuditTrailIssue[] = [];
  const keys = new Map<string, Promise<CryptoKey>>();
  const chains = new Map<string, Array<{ integrity: AuditIntegrity; entryId?: string }>>();

  function keyFor(keyId: string | undefined): Promise<CryptoKey> | undefined {
    const { secret } = options;
    const value =
      typeof secret === "string"
        ? secret
        : keyId !== undefined && Object.hasOwn(secret, keyId)
          ? secret[keyId]
          : undefined;
    if (!value) return undefined;
    let key = keys.get(value);
    if (!key) keys.set(value, (key = importKey(value)));
    return key;
  }

  for (const raw of entries) {
    const entry = toPlain(raw) as Record<string, unknown>;
    const integrity = readIntegrity(entry.integrity);
    const entryId = typeof entry.id === "string" ? { entryId: entry.id } : {};
    if (!integrity) {
      issues.push({ type: "unsigned", ...entryId });
      continue;
    }
    const { hash, ...link } = integrity;
    const position = { ...entryId, chainId: link.chainId, seq: link.seq };
    const key = keyFor(link.keyId);
    if (!key) {
      issues.push({ type: "unknown-key", ...position });
    } else if ((await hashEntry(await key, entry, link)) !== hash) {
      issues.push({ type: "modified", ...position });
    }
    const chain = chains.get(link.chainId) ?? [];
    chain.push({ integrity, ...entryId });
    chains.set(link.chainId, chain);
  }

  const summaries: AuditChainSummary[] = [];
  for (const [chainId, chain] of chains) {
    chain.sort((a, b) => a.integrity.seq - b.integrity.seq);
    chain.forEach(({ integrity, entryId }, index) => {
      const position = { ...(entryId ? { entryId } : {}), chainId, seq: integrity.seq };
      const previous = chain[index - 1]?.integrity;
      if (!previous) {
        if (integrity.seq === 1 && integrity.prevHash !== null) {
          issues.push({ type: "broken-link", ...position });
        }
      } else if (integrity.seq === previous.seq) {
        issues.push({ type: "duplicate", ...position });
      } else if (integrity.seq > previous.seq + 1) {
        issues.push({ type: "missing", ...position });
      } else if (integrity.prevHash !== previous.hash) {
        issues.push({ type: "broken-link", ...position });
      }
    });
    const first = chain[0]!.integrity;
    const last = chain[chain.length - 1]!.integrity;
    summaries.push({
      chainId,
      firstSeq: first.seq,
      lastSeq: last.seq,
      lastHash: last.hash,
      count: chain.length,
    });
  }

  return { valid: issues.length === 0, issues, chains: summaries };
}

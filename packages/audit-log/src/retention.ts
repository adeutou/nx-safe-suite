import type { AuditRetentionOptions } from "./types";

const DAY_MS = 86_400_000;

function assertDays(days: number | null, label: string): void {
  if (days !== null && !(Number.isFinite(days) && days > 0)) {
    throw new Error(`createAuditLog: ${label} must be a positive number of days, or null.`);
  }
}

/** Returns the retention, in days, of an action; `null` means forever. */
export function createRetentionPolicy(
  options: AuditRetentionOptions,
): (action: string) => number | null {
  const { days, rules = [] } = options;
  assertDays(days, "retention.days");
  for (const rule of rules) assertDays(rule.days, `retention for "${rule.action}"`);

  return (action) => {
    const rule = rules.find(({ action: pattern }) =>
      pattern.endsWith("*") ? action.startsWith(pattern.slice(0, -1)) : action === pattern,
    );
    return rule ? rule.days : days;
  };
}

export function expirationDate(timestamp: string, days: number): string {
  return new Date(Date.parse(timestamp) + days * DAY_MS).toISOString();
}

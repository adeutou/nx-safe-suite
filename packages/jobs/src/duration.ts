/** Milliseconds, or a string such as `"500ms"`, `"30s"`, `"5m"`, `"2h"`, `"7d"`. */
export type Duration = number | string;

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function toMs(duration: Duration, name: string): number {
  if (typeof duration === "number") {
    if (Number.isFinite(duration) && duration >= 0) return duration;
  } else {
    const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(duration);
    if (match) return Number(match[1]) * UNITS[match[2]!]!;
  }
  throw new Error(
    `${name}: invalid duration ${JSON.stringify(duration)}. ` +
      `Use milliseconds or a string such as "30s", "5m" or "2h".`,
  );
}

/**
 * Version folder names: `YYYY-MM-DD_HH-mm-ss` plus an optional collision
 * suffix (`-2`, `-3`, …) when the same second is reused (parallel runs,
 * DST fall-back).
 *
 * Kept free of `fs` imports so retention planning (and any client-side label
 * helper) can share the exact same parsing/sorting rules.
 */
export const VERSION_DIR_PATTERN =
  /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

export const VERSION_DIR_BASE_PATTERN =
  /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d+))?$/;

export type ParsedVersionDirName = {
  /** YYYY-MM-DD_HH-mm-ss */
  base: string;
  /** 1 for the unsuffixed folder, 2+ for `-2`, `-3`, … */
  ordinal: number;
};

export function parseVersionDirName(name: string): ParsedVersionDirName | null {
  const match = VERSION_DIR_BASE_PATTERN.exec(name);
  if (!match?.[1]) return null;
  const parsedOrdinal = match[2] ? Number(match[2]) : 1;
  return {
    base: match[1],
    ordinal: Number.isSafeInteger(parsedOrdinal) && parsedOrdinal > 0 ? parsedOrdinal : 1,
  };
}

/** Name for the `ordinal`-th version folder created in the same second. */
export function formatVersionDirName(timestamp: string, ordinal = 1): string {
  return ordinal > 1 ? `${timestamp}-${ordinal}` : timestamp;
}

/**
 * Ascending chronological order. Falls back to a plain string compare for
 * names that do not look like version folders.
 */
export function compareVersionDirNames(a: string, b: string): number {
  const parsedA = parseVersionDirName(a);
  const parsedB = parseVersionDirName(b);
  if (!parsedA || !parsedB) return a.localeCompare(b);
  if (parsedA.base !== parsedB.base) return parsedA.base < parsedB.base ? -1 : 1;
  return parsedA.ordinal - parsedB.ordinal;
}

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
 * A version being deleted is renamed to this first, so a delete that stops
 * half way never leaves something that still looks like a complete version.
 */
export const DELETING_VERSION_PREFIX = '.deleting-';

/** Name of the version a `.deleting-<version>[.<hex>]` entry came from, or null. */
export function parseDeletingVersionName(entry: string): string | null {
  if (!entry.startsWith(DELETING_VERSION_PREFIX)) return null;
  const name = entry.slice(DELETING_VERSION_PREFIX.length).replace(/\.[0-9a-f]+$/, '');
  return parseVersionDirName(name) ? name : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatTimestampParts(date: Date, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value;
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const hour = get('hour');
    const minute = get('minute');
    const second = get('second');
    if (year && month && day && hour && minute && second) {
      return `${year}-${month}-${day}_${hour}-${minute}-${second}`;
    }
  } catch {
    // Invalid IANA zone: fall back to the process timezone below.
  }
  return null;
}

/**
 * Base version name (`YYYY-MM-DD_HH-mm-ss`) for `date` in the app timezone.
 *
 * Version folder names are calendar identities for retention: GFS buckets a
 * name's date in the app timezone (the setting cron uses), so the name must be
 * generated in that same timezone. Formatting in the process timezone (UTC in
 * Docker) put evening runs on the wrong day/week/month. Existing folders keep
 * their names; this only affects names generated from now on.
 */
export function formatVersionTimestamp(
  date: Date = new Date(),
  timeZone?: string | null
): string {
  if (timeZone) {
    const zoned = formatTimestampParts(date, timeZone);
    if (zoned) return zoned;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}_${pad2(
    date.getHours()
  )}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}`;
}

/**
 * Ascending chronological order. Falls back to a plain string compare for
 * names that do not look like version folders.
 *
 * Names are wall-clock stamps: around a DST fall-back the repeated hour makes
 * strict chronological order impossible (a later run may carry an earlier
 * name). The collision suffix still puts a repeat of the exact same second
 * after the first, and callers protect the just-written folder / only use the
 * previous name as an rsync `--link-dest` (content-safe), so this is cosmetic.
 */
export function compareVersionDirNames(a: string, b: string): number {
  const parsedA = parseVersionDirName(a);
  const parsedB = parseVersionDirName(b);
  if (!parsedA || !parsedB) return a.localeCompare(b);
  if (parsedA.base !== parsedB.base) return parsedA.base < parsedB.base ? -1 : 1;
  return parsedA.ordinal - parsedB.ordinal;
}

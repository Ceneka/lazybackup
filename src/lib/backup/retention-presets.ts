// Deep import: the package root pulls in CronJob → child_process, which breaks
// the client bundle (this helper runs in the backup form).
import { CronTime } from 'cron/dist/time';
import { DEFAULT_GFS_RETENTION } from './gfs-retention';

/** Hard cap the schema enforces for versionsToKeep. */
export const MAX_VERSIONS_TO_KEEP = 100;

/** Suggested smart-retention policy (newest per day / week / month). */
export const GFS_RETENTION_PRESET = {
  label: 'Smart: daily / weekly / monthly',
  ...DEFAULT_GFS_RETENTION,
} as const;

/** Upper bound on cron occurrences we enumerate (one past the clamp, to detect overflow). */
const MAX_OCCURRENCES_SCANNED = MAX_VERSIONS_TO_KEEP + 1;

export const RETENTION_WINDOW_PRESETS = [
  { label: '1 week', days: 7 },
  { label: '2 weeks', days: 14 },
  { label: '1 month', days: 30 },
  { label: '3 months', days: 90 },
] as const;

/**
 * Number of scheduled runs the cron expression produces within the next `days`
 * days, clamped to 1..100 (the versionsToKeep range). Returns null when the cron
 * or timezone is invalid, or when the next run cannot be computed.
 */
export function versionsForRetentionWindow(
  cron: string,
  days: number,
  timezone?: string
): number | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  const windowEnd = Date.now() + days * 24 * 60 * 60 * 1000;
  try {
    // CronTime.getNextDateFrom walks one occurrence at a time, so sparse schedules
    // (yearly, Feb 29) do not trip the library's enumeration limit.
    const time = new CronTime(cron, timezone ?? undefined);
    let cursor = new Date();
    let inWindow = 0;
    while (inWindow < MAX_OCCURRENCES_SCANNED) {
      const next = time.getNextDateFrom(cursor).toJSDate();
      if (next.getTime() > windowEnd) break;
      inWindow += 1;
      cursor = next;
    }
    return Math.min(MAX_VERSIONS_TO_KEEP, Math.max(1, inWindow));
  } catch {
    return null;
  }
}

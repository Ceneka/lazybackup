import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import { inArray } from 'drizzle-orm';
import { settings } from '@/lib/db/schema';

/**
 * Settings KV keys controlling scheduled verification of deduplicated stores.
 *
 * Quick checks (metadata only) default to weekly. Deep checks read every pack
 * and default to off (0) because on S3 they may bill the traffic.
 */
export const DEDUP_VERIFY_INTERVAL_DAYS_KEY = 'dedupVerifyIntervalDays';
export const DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY = 'dedupDeepVerifyIntervalDays';

export const DEFAULT_DEDUP_VERIFY_INTERVAL_DAYS = 7;
export const DEFAULT_DEDUP_DEEP_VERIFY_INTERVAL_DAYS = 0;
export const MAX_DEDUP_VERIFY_INTERVAL_DAYS = 365;

export type DedupVerifyIntervals = {
  /** Quick check interval in days; 0 = off. */
  quickDays: number;
  /** Deep check interval in days; 0 = off. */
  deepDays: number;
};

type VerifySettingsDatabase = LibSQLDatabase<typeof schemaTypes>;

function isVerifyIntervalKey(key: string): boolean {
  return (
    key === DEDUP_VERIFY_INTERVAL_DAYS_KEY ||
    key === DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY
  );
}

/** Parse a stored interval; junk falls back to the key's default. */
export function parseDedupVerifyIntervalDays(
  key: string,
  value: string | null | undefined
): number {
  const fallback =
    key === DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY
      ? DEFAULT_DEDUP_DEEP_VERIFY_INTERVAL_DAYS
      : DEFAULT_DEDUP_VERIFY_INTERVAL_DAYS;
  if (value == null || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_DEDUP_VERIFY_INTERVAL_DAYS
  ) {
    return fallback;
  }
  return parsed;
}

/**
 * Validate one of the two interval settings as submitted by
 * `POST /api/settings`. Returns an error message, or null when acceptable.
 */
export function validateDedupVerifySetting(
  key: string,
  value: string | undefined
): string | null {
  if (!isVerifyIntervalKey(key) || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null; // falls back to the default
  if (!/^\d+$/.test(trimmed)) {
    return `Invalid ${key}: use a whole number of days (0 = off).`;
  }
  const parsed = Number(trimmed);
  if (parsed > MAX_DEDUP_VERIFY_INTERVAL_DAYS) {
    return `Invalid ${key}: use 0–${MAX_DEDUP_VERIFY_INTERVAL_DAYS} days (0 = off).`;
  }
  return null;
}

export function dedupVerifySchedulingEnabled(intervals: DedupVerifyIntervals): boolean {
  return intervals.quickDays > 0 || intervals.deepDays > 0;
}

/** Read both interval settings in one query. */
export async function readDedupVerifyIntervals(
  database: VerifySettingsDatabase
): Promise<DedupVerifyIntervals> {
  const rows = await database
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(
      inArray(settings.key, [
        DEDUP_VERIFY_INTERVAL_DAYS_KEY,
        DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY,
      ])
    );
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    quickDays: parseDedupVerifyIntervalDays(
      DEDUP_VERIFY_INTERVAL_DAYS_KEY,
      byKey.get(DEDUP_VERIFY_INTERVAL_DAYS_KEY)
    ),
    deepDays: parseDedupVerifyIntervalDays(
      DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY,
      byKey.get(DEDUP_DEEP_VERIFY_INTERVAL_DAYS_KEY)
    ),
  };
}

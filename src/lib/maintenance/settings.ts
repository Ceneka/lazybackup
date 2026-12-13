import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import { inArray } from 'drizzle-orm';
import { settings } from '@/lib/db/schema';

/**
 * Settings KV keys for the history janitor (Settings → General → Maintenance).
 *
 * Both defaults are deliberately conservative: `historyRetentionDays = 0`
 * keeps every row forever (existing installs see no change until they opt
 * in), and `historyKeepPerBackup = 50` is the floor that is always kept per
 * backup config when retention is enabled.
 */
export const HISTORY_RETENTION_DAYS_KEY = 'historyRetentionDays';
export const HISTORY_KEEP_PER_BACKUP_KEY = 'historyKeepPerBackup';

export const DEFAULT_HISTORY_RETENTION_DAYS = 0;
export const DEFAULT_HISTORY_KEEP_PER_BACKUP = 50;

export const MAX_HISTORY_RETENTION_DAYS = 3650;
export const MAX_HISTORY_KEEP_PER_BACKUP = 100_000;

export type HistoryRetentionSettings = {
  /** 0 = keep finished runs forever. */
  retentionDays: number;
  /** Newest runs always kept per backup config, whatever their age. */
  keepPerBackup: number;
};

type MaintenanceDatabase = LibSQLDatabase<typeof schemaTypes>;

/** Parse a stored retention value; junk falls back to the default. */
export function parseHistoryRetentionDays(value: string | null | undefined): number {
  if (value == null || value.trim() === '') return DEFAULT_HISTORY_RETENTION_DAYS;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_HISTORY_RETENTION_DAYS) {
    return DEFAULT_HISTORY_RETENTION_DAYS;
  }
  return parsed;
}

/** Parse a stored keep floor; junk falls back to the default. */
export function parseHistoryKeepPerBackup(value: string | null | undefined): number {
  if (value == null || value.trim() === '') return DEFAULT_HISTORY_KEEP_PER_BACKUP;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_HISTORY_KEEP_PER_BACKUP) {
    return DEFAULT_HISTORY_KEEP_PER_BACKUP;
  }
  return parsed;
}

/**
 * Validate one of the two settings as submitted by `POST /api/settings`.
 * Returns an error message, or null when the value is acceptable.
 */
export function validateMaintenanceSetting(
  key: string,
  value: string | undefined
): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null; // fall back to the default
  if (!/^\d+$/.test(trimmed)) {
    return `Invalid ${key}: use a whole number.`;
  }
  const parsed = Number(trimmed);
  if (key === HISTORY_RETENTION_DAYS_KEY) {
    if (parsed > MAX_HISTORY_RETENTION_DAYS) {
      return `Invalid ${key}: use 0–${MAX_HISTORY_RETENTION_DAYS} days (0 = keep forever).`;
    }
    return null;
  }
  if (key === HISTORY_KEEP_PER_BACKUP_KEY) {
    if (parsed > MAX_HISTORY_KEEP_PER_BACKUP) {
      return `Invalid ${key}: use 0–${MAX_HISTORY_KEEP_PER_BACKUP} runs.`;
    }
    return null;
  }
  return null;
}

/** Read both maintenance settings in one query. */
export async function readHistoryRetentionSettings(
  database: MaintenanceDatabase
): Promise<HistoryRetentionSettings> {
  const rows = await database
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, [HISTORY_RETENTION_DAYS_KEY, HISTORY_KEEP_PER_BACKUP_KEY]));

  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    retentionDays: parseHistoryRetentionDays(byKey.get(HISTORY_RETENTION_DAYS_KEY)),
    keepPerBackup: parseHistoryKeepPerBackup(byKey.get(HISTORY_KEEP_PER_BACKUP_KEY)),
  };
}

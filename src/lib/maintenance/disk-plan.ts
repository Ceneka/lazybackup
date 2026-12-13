/**
 * Pure disk-space thresholds. No fs/DB imports so the Status UI hook can load
 * these from a client bundle and the rules are easy to unit-test.
 */

const GIB = 1024 * 1024 * 1024;

/** Warn (Status) below 10% or 5 GiB free. */
export const STATUS_WARN_FREE_RATIO = 0.1;
export const STATUS_WARN_FREE_BYTES = 5 * GIB;

/** Fail (Status) below 2% or 1 GiB free. */
export const STATUS_CRITICAL_FREE_RATIO = 0.02;
export const STATUS_CRITICAL_FREE_BYTES = 1 * GIB;

/** Never run a big backup into less than this much free space. */
export const PREFLIGHT_MIN_FREE_BYTES = 1 * GIB;

export type DiskSpaceLevel = 'ok' | 'warn' | 'critical';

/** Human-readable bytes for status/log lines (matches the app's formatBytes). */
export function formatDiskBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/** True when free space is below 2% or 1 GiB (critical). */
export function isDiskSpaceCritical(freeBytes: number, totalBytes: number): boolean {
  if (!Number.isFinite(freeBytes)) return false;
  if (freeBytes < STATUS_CRITICAL_FREE_BYTES) return true;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return false;
  return freeBytes / totalBytes < STATUS_CRITICAL_FREE_RATIO;
}

/**
 * Severity for the Status page and the dashboard:
 * critical under 2% or 1 GiB, warn under 10% or 5 GiB, ok otherwise.
 */
export function diskSpaceLevel(freeBytes: number, totalBytes: number): DiskSpaceLevel {
  if (isDiskSpaceCritical(freeBytes, totalBytes)) return 'critical';
  if (!Number.isFinite(freeBytes)) return 'ok';
  if (freeBytes < STATUS_WARN_FREE_BYTES) return 'warn';
  if (totalBytes > 0 && freeBytes / totalBytes < STATUS_WARN_FREE_RATIO) return 'warn';
  return 'ok';
}

/**
 * Free space that should remain before a run starts: at least 1 GiB, and twice
 * the size of the config's last successful run when that is bigger.
 */
export function preflightThresholdBytes(lastSuccessBytes: number | null | undefined): number {
  const last = Number(lastSuccessBytes);
  if (!Number.isFinite(last) || last <= 0) return PREFLIGHT_MIN_FREE_BYTES;
  return Math.max(PREFLIGHT_MIN_FREE_BYTES, Math.ceil(last * 2));
}

/** A preflight warning is due when free space is under the threshold. */
export function isLowOnDiskSpace(
  freeBytes: number,
  lastSuccessBytes: number | null | undefined
): boolean {
  return freeBytes < preflightThresholdBytes(lastSuccessBytes);
}

/** One `Low disk space:` line (never fails a run, only warns in the log). */
export function formatLowDiskSpaceLine(options: {
  path: string;
  freeBytes: number;
  lastSuccessBytes: number | null | undefined;
}): string {
  const threshold = preflightThresholdBytes(options.lastSuccessBytes);
  const last = Number(options.lastSuccessBytes);
  const basis =
    Number.isFinite(last) && last > 0
      ? `2× the last successful run (${formatDiskBytes(last)})`
      : 'the 1 GB minimum reserve';
  return `Low disk space: ${options.path} has ${formatDiskBytes(options.freeBytes)} free, below ${formatDiskBytes(threshold)} (${basis}).`;
}

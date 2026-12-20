/**
 * Pick how a deduplicated Docker volume / database run feeds the chunker:
 *
 * - `stream`: the producer's gzip bytes go straight into the chunk store; the
 *   host only needs room for ~2 packs (~34 MiB) in its temp dir.
 * - `stage`: the archive is written to the temp dir first, then chunked. The
 *   dump finishes as fast as the source allows instead of being paced by the
 *   upload (and `bandwidthLimitKbps`), so the source transaction / volume tar
 *   stays open for less time. Only chosen when the temp dir clearly has room.
 *
 * Pure: callers pass the env value, the temp dir's free bytes and the size
 * estimate (the config's last successful run).
 */
import { PREFLIGHT_MIN_FREE_BYTES, formatDiskBytes } from '@/lib/maintenance/disk-plan';

export type DedupArchiveMode = 'stream' | 'stage';
export type DedupArchiveStagingSetting = 'auto' | DedupArchiveMode;

export const DEDUP_ARCHIVE_STAGING_ENV = 'DEDUP_ARCHIVE_STAGING';

export type DedupArchiveModeDecision = {
  mode: DedupArchiveMode;
  /** Short reason, also embedded in `logLine`. */
  reason: string;
  /** One log line naming the decision and its reason. */
  logLine: string;
};

/** Parse `DEDUP_ARCHIVE_STAGING` (unknown/empty values mean `auto`). */
export function parseDedupArchiveStaging(
  value: string | null | undefined
): DedupArchiveStagingSetting {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'stream' || normalized === 'stage') return normalized;
  return 'auto';
}

/** Free temp space required before staging: max(2 × estimate, estimate + 1 GiB). */
export function dedupStagingRequiredBytes(estimateBytes: number): number {
  return Math.max(Math.ceil(estimateBytes * 2), Math.ceil(estimateBytes + PREFLIGHT_MIN_FREE_BYTES));
}

export function chooseDedupArchiveMode(options: {
  setting: DedupArchiveStagingSetting;
  /** Free bytes in the host temp dir; null when statfs failed. */
  tmpFreeBytes: number | null;
  /** Size of the config's last successful run; null on the first run. */
  estimateBytes: number | null;
  /** Temp dir label for the log line (e.g. `/tmp`). */
  tmpDir: string;
  /** What is being produced, for the log line (`dump`, `volume archive`). */
  what: string;
}): DedupArchiveModeDecision {
  const { setting, tmpDir, what } = options;
  const streamLine = (reason: string) =>
    `Deduplicated landing: streaming the ${what} into chunks (no temporary archive; ${reason})`;
  const stageLine = (reason: string) =>
    `Deduplicated landing: staging the ${what} in ${tmpDir} first (${reason})`;

  if (setting === 'stream' || setting === 'stage') {
    const reason = `${DEDUP_ARCHIVE_STAGING_ENV}=${setting}`;
    return {
      mode: setting,
      reason,
      logLine: setting === 'stream' ? streamLine(reason) : stageLine(reason),
    };
  }

  const estimate = Number(options.estimateBytes);
  if (!Number.isFinite(estimate) || estimate <= 0) {
    const reason = 'no size estimate yet';
    return { mode: 'stream', reason, logLine: streamLine(reason) };
  }
  const required = dedupStagingRequiredBytes(estimate);
  const free = options.tmpFreeBytes;
  if (free == null || !Number.isFinite(free)) {
    const reason = `${tmpDir} free space unknown`;
    return { mode: 'stream', reason, logLine: streamLine(reason) };
  }
  if (free < required) {
    const reason = `${tmpDir} free ${formatDiskBytes(free)} < ${formatDiskBytes(required)} needed`;
    return { mode: 'stream', reason, logLine: streamLine(reason) };
  }
  const reason = `${tmpDir} free ${formatDiskBytes(free)} ≥ ${formatDiskBytes(required)} needed`;
  return { mode: 'stage', reason, logLine: stageLine(reason) };
}

/**
 * Pick how a deduplicated restore / download / linked copy reads its archive
 * (same `DEDUP_ARCHIVE_STAGING` knob as backups, so `stream` forces streaming
 * in both directions):
 *
 * - `stream`: the materialized bytes are read straight from the chunk store
 *   (restores read it twice: a full verification pass, then the restore pass).
 * - `stage`: the archive is written to the temp dir first (today's flow, one
 *   chunk-store read). Only when the temp dir clearly has room for
 *   `estimateBytes`: the temp bytes the staged flow needs (stored bytes, ×2
 *   for an encrypted download that writes plain + `.age`).
 */
export function chooseDedupRestoreMode(options: {
  setting: DedupArchiveStagingSetting;
  tmpFreeBytes: number | null;
  estimateBytes: number;
  tmpDir: string;
  /** Log prefix subject: `restore`, `download`, `linked copy`. */
  purpose: string;
  /** Stream passes for the log line, e.g. `verify pass, then restore pass`. */
  streamPasses: string;
}): DedupArchiveModeDecision {
  const decision = chooseDedupArchiveMode({
    setting: options.setting,
    tmpFreeBytes: options.tmpFreeBytes,
    // Restores always know their size; an empty archive needs no staging.
    estimateBytes: Math.max(1, options.estimateBytes),
    tmpDir: options.tmpDir,
    what: 'archive',
  });
  const label = `Deduplicated ${options.purpose}`;
  const logLine =
    decision.mode === 'stream'
      ? `${label}: streaming the archive from the chunk store (${options.streamPasses}; no temporary archive; ${decision.reason})`
      : `${label}: staging the archive in ${options.tmpDir} first (${decision.reason})`;
  return { ...decision, logLine };
}

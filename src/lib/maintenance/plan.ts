/**
 * Pure rules for the history janitor. Kept free of DB/filesystem imports so
 * the safety logic is unit-testable and can be re-checked in JavaScript right
 * before a row is deleted.
 */

/** Rows deleted per statement; keeps WAL frames and locks short. */
export const HISTORY_PRUNE_BATCH_SIZE = 500;

/** Finished rows older than this keep only a short log tail. */
export const LOG_TRIM_AFTER_DAYS = 30;

/** Characters kept at the end of an old log (same style as the 512K write cap). */
export const LOG_OUTPUT_TRIM_CHARS = 16 * 1024;

/**
 * Do not re-trim a log that is already short. The truncation marker adds a few
 * dozen characters, so a trimmed log can still be slightly longer than
 * `LOG_OUTPUT_TRIM_CHARS`; this margin stops an endless trim loop.
 */
export const LOG_TRIM_MARKER_MARGIN_CHARS = 256;

/** VACUUM only when the freelist is worth the operation. */
export const VACUUM_FREELIST_RATIO = 0.25;

/** `audit_log` rows older than this are deleted in the same pass. */
export const AUDIT_LOG_RETENTION_DAYS = 180;

export type RetentionRow = {
  id: string;
  configId: string;
  status: 'running' | 'success' | 'failed';
  /** 1 = newest run of its config, by start_time. */
  rank: number;
  mailboxPending: boolean;
  artifactRemoved: boolean;
  artifactPath: string | null;
  /** Version folder a failed run may have left at the destination. */
  versionPath?: string | null;
};

export type PruneRules = {
  /** Newest runs kept per config, by rank (1-based). */
  keepPerBackup: number;
  /**
   * Run ids that must survive this pass regardless of age: the parent run of a
   * linked copy's latest run, plus the latest successful run with a live
   * artifact of every config.
   */
  protectedIds: ReadonlySet<string>;
};

/**
 * A history row is prunable only when all of these hold:
 *
 * - it is finished (never delete `running`),
 * - it is not waiting for Bro Space delivery (`mailboxPending`),
 * - it is beyond the newest `keepPerBackup` runs of its config,
 * - it is not protected (copy parent / latest live success),
 * - its artifact is already gone (`artifactRemoved`) or it never had one
 *   (`failed` rows). A live artifact is never orphaned by retention,
 * - it is not the only record that a version folder is incomplete: without the
 *   row, retention would count that folder as a good version.
 */
export function isHistoryRowPrunable(row: RetentionRow, rules: PruneRules): boolean {
  if (row.status === 'running') return false;
  if (row.mailboxPending) return false;
  if (row.rank <= rules.keepPerBackup) return false;
  if (rules.protectedIds.has(row.id)) return false;
  if (row.status === 'failed' && row.versionPath) return false;
  if (row.artifactRemoved) return true;
  return row.artifactPath == null && row.status === 'failed';
}

/**
 * Vacuum when the SQLite freelist holds more than a quarter of all pages —
 * enough dead pages that rewriting the file is worth the pause.
 */
export function shouldVacuum(
  freelistPages: number,
  pageCount: number,
  ratio = VACUUM_FREELIST_RATIO
): boolean {
  if (!Number.isFinite(freelistPages) || !Number.isFinite(pageCount)) return false;
  if (pageCount <= 0 || freelistPages <= 0) return false;
  return freelistPages / pageCount > ratio;
}

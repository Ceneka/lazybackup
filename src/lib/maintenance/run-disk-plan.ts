/**
 * Pure planner for the backup disk-space preflight: how a run uses this
 * host's temp dir (`os.tmpdir()`, i.e. `TMPDIR`) and how much a local
 * destination is expected to grow. No fs/DB imports (unit-tested table).
 *
 * The preflight only warns; it never fails a run.
 */
import { PREFLIGHT_MIN_FREE_BYTES, formatDiskBytes, preflightThresholdBytes } from './disk-plan';

const MIB = 1024 * 1024;

/**
 * Free temp space a streamed deduplicated run wants: the chunk lander keeps
 * one pack it is filling plus at most two sealed packs uploading
 * (`MAX_UPLOADING_PACKS`), each ≤ 64 MiB (`MAX_PACK_BYTES`, ~16 MiB target):
 * 192 MiB worst case, rounded up for index/temp files.
 */
export const STREAM_TEMP_MIN_FREE_BYTES = 256 * MIB;
/** Worst-case packs in flight, for the log line (3 × 64 MiB). */
export const STREAM_TEMP_PACK_BYTES = 192 * MIB;

/** How this run uses the host temp dir. */
export type TempDirUse = 'none' | 'stream' | 'stage';

/** What a `stage` run writes into the temp dir (drives the log wording). */
export type TempStageKind =
  | 'archive'
  | 'dedup-stage'
  | 'sqlite-snapshot'
  | 'relay'
  | 'pull'
  | 's3-download'
  | 'instance'
  | 'git';

/** Basis for the local-destination growth estimate. */
export type DestinationGrowth = 'dedup' | 'tree' | 'archive';

export type RunDiskShape = {
  sourceType: 'path' | 'docker_volume' | 'database' | 'lazybackup_instance' | 'git_repo';
  sourceKind: 'local' | 'server' | 's3' | 'git';
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  dedup: boolean;
  /** Effective age encryption (Bro forces it on; instance archives never). */
  encrypted: boolean;
  dbEngine?: string | null;
  /** Linked copy (path parents re-run executeBackup with the parent tree as source). */
  linkedCopy?: boolean;
  /** Parsed `DEDUP_ARCHIVE_STAGING`. */
  dedupArchiveStaging?: 'auto' | 'stream' | 'stage';
};

export type RunDiskPlan = {
  temp: TempDirUse;
  /** Set when `temp === 'stage'`. */
  stage?: TempStageKind;
  destination: DestinationGrowth;
};

export function planRunDiskUse(shape: RunDiskShape): RunDiskPlan {
  const { sourceType, sourceKind, destinationKind, dedup } = shape;
  const encrypted = shape.encrypted || destinationKind === 'peer';
  const stage = (kind: TempStageKind, destination: DestinationGrowth): RunDiskPlan => ({
    temp: 'stage',
    stage: kind,
    destination,
  });

  if (sourceType === 'lazybackup_instance') return stage('instance', 'archive');

  if (sourceType === 'git_repo') {
    // Dedup streams the cached mirror as tar members; otherwise `tar` → tmp.
    return dedup ? { temp: 'stream', destination: 'dedup' } : stage('git', 'archive');
  }

  if (sourceType === 'docker_volume' || sourceType === 'database') {
    // A local SQLite source always snapshots into this host's temp dir (Bun
    // VACUUM INTO or `sqlite3 .backup` under ${TMPDIR:-/tmp}).
    if (sourceType === 'database' && shape.dbEngine === 'sqlite' && sourceKind === 'local') {
      return stage('sqlite-snapshot', dedup ? 'dedup' : 'archive');
    }
    if (dedup) {
      // `auto` stages only when the temp dir already has room, so it is never
      // the tight case: plan for streaming.
      return shape.dedupArchiveStaging === 'stage'
        ? stage('dedup-stage', 'dedup')
        : { temp: 'stream', destination: 'dedup' };
    }
    // Unencrypted local destinations get the archive in place (`.partial`).
    if (destinationKind === 'local' && !encrypted) {
      return { temp: 'none', destination: 'archive' };
    }
    return stage('archive', 'archive');
  }

  // --- path ---
  if (dedup) {
    // Linked copies of S3 trees keep the classic staged download + archive.
    if (sourceKind === 's3' && shape.linkedCopy) return stage('s3-download', 'dedup');
    // Local/server incremental or full-tar fallback, S3 incremental.
    return { temp: 'stream', destination: 'dedup' };
  }
  if (encrypted) {
    // One packed archive in tmp (server/S3 sources pull the tree there first).
    if (sourceKind === 's3') return stage('s3-download', 'archive');
    return stage('archive', 'archive');
  }
  if (sourceKind === 's3') {
    // S3 → local downloads straight into the destination; other targets relay.
    return destinationKind === 'local'
      ? { temp: 'none', destination: 'tree' }
      : stage('s3-download', 'tree');
  }
  if (sourceKind === 'server' && destinationKind === 'server') {
    // Direct rsync when the source reaches the destination, else a relay here.
    return stage('relay', 'tree');
  }
  if (sourceKind === 'server' && destinationKind === 's3') return stage('pull', 'tree');
  // local→local, server→local, local→server rsync; local→S3 uploads in place.
  return { temp: 'none', destination: 'tree' };
}

export type LastRunSizes = {
  totalSize?: number | null;
  transferredSize?: number | null;
  artifactSize?: number | null;
};

function positive(value: number | null | undefined): number | null {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n > 0 ? n : null;
}

function known(value: number | null | undefined): number | null {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n >= 0 ? n : null;
}

export type DiskNeed = {
  bytes: number;
  /** Parenthesised basis, e.g. `2× the last successful run (9.3 GB)`; empty for streams. */
  basis: string;
};

const MIN_BASIS = 'the 1 GB minimum reserve';

/** Temp-dir need for a plan; null when the run does not use the temp dir. */
export function tempDirNeed(
  plan: RunDiskPlan,
  last: LastRunSizes | null,
  options: { sqliteSnapshotBytes?: number | null } = {}
): DiskNeed | null {
  if (plan.temp === 'none') return null;
  if (plan.temp === 'stream') {
    return { bytes: STREAM_TEMP_MIN_FREE_BYTES, basis: '' };
  }
  const total = positive(last?.totalSize);
  const base = preflightThresholdBytes(total);
  const snapshot = plan.stage === 'sqlite-snapshot' ? positive(options.sqliteSnapshotBytes) : null;
  if (snapshot != null) {
    const withSnapshot = Math.ceil(snapshot + (total ?? 0));
    if (withSnapshot > base) {
      return {
        bytes: withSnapshot,
        basis: total
          ? `the database file (${formatDiskBytes(snapshot)}) + the last archive (${formatDiskBytes(total)})`
          : `the database file (${formatDiskBytes(snapshot)})`,
      };
    }
  }
  return {
    bytes: base,
    basis: total && base > PREFLIGHT_MIN_FREE_BYTES
      ? `2× the last successful run (${formatDiskBytes(total)})`
      : MIN_BASIS,
  };
}

/** Local-destination need: what this run is expected to add there. */
export function destinationNeed(plan: RunDiskPlan, last: LastRunSizes | null): DiskNeed {
  let size: number | null = null;
  let label = 'the last successful run';
  if (plan.destination === 'dedup') {
    size = known(last?.artifactSize);
    label = "the last run's new deduplicated data";
    if (size == null) {
      size = positive(last?.totalSize);
      label = 'the last successful run';
    }
  } else if (plan.destination === 'tree') {
    size = known(last?.transferredSize);
    label = "the last run's changed files";
    if (size == null) {
      size = positive(last?.totalSize);
      label = 'the last successful run';
    }
  } else {
    size = positive(last?.totalSize);
  }
  const bytes = preflightThresholdBytes(size);
  return {
    bytes,
    basis:
      size != null && bytes > PREFLIGHT_MIN_FREE_BYTES
        ? `2× ${label} (${formatDiskBytes(size)})`
        : MIN_BASIS,
  };
}

const STAGE_WHAT: Record<TempStageKind, string> = {
  archive: 'stages its archive there before uploading',
  'dedup-stage': 'stages its archive there first (DEDUP_ARCHIVE_STAGING=stage)',
  'sqlite-snapshot': 'writes a SQLite snapshot there first',
  relay: 'relays the files through there when the source cannot reach the destination',
  pull: 'pulls the files there before uploading',
  's3-download': 'downloads the S3 objects there first',
  instance: 'packs the instance archive there',
  git: 'packs the Git mirror archive there',
};

const STAGE_FIX: Record<TempStageKind, string> = {
  archive: 'Point TMPDIR at a larger disk or enable deduplicated storage.',
  'dedup-stage': 'Point TMPDIR at a larger disk or unset DEDUP_ARCHIVE_STAGING.',
  'sqlite-snapshot': 'Point TMPDIR at a larger disk.',
  relay: 'Point TMPDIR at a larger disk or enable deduplicated storage.',
  pull: 'Point TMPDIR at a larger disk or enable deduplicated storage.',
  's3-download': 'Point TMPDIR at a larger disk or enable deduplicated storage.',
  instance: 'Point TMPDIR at a larger disk.',
  git: 'Point TMPDIR at a larger disk or enable deduplicated storage.',
};

function tempPurpose(plan: RunDiskPlan): { what: string; fix: string } {
  if (plan.temp === 'stream') {
    return {
      what: `this deduplicated run keeps the packs it is uploading there (up to ${formatDiskBytes(STREAM_TEMP_PACK_BYTES)})`,
      fix: 'Point TMPDIR at a larger disk.',
    };
  }
  const kind = plan.stage ?? 'archive';
  return { what: `this run ${STAGE_WHAT[kind]}`, fix: STAGE_FIX[kind] };
}

const DEST_WHAT = 'the destination needs room for the new data of this run';
const DEST_FIX = 'Free space there or tighten retention.';

/** `Low disk space:` line for the host temp dir. */
export function formatTempLowDiskLine(options: {
  path: string;
  freeBytes: number;
  need: DiskNeed;
  plan: RunDiskPlan;
}): string {
  const { what, fix } = tempPurpose(options.plan);
  const basis = options.need.basis ? ` (${options.need.basis})` : '';
  return `Low disk space: ${options.path} has ${formatDiskBytes(options.freeBytes)} free, below ${formatDiskBytes(options.need.bytes)}${basis}; ${what}. ${fix}`;
}

/** `Low disk space:` line for a local destination. */
export function formatDestinationLowDiskLine(options: {
  path: string;
  freeBytes: number;
  need: DiskNeed;
}): string {
  return `Low disk space: ${options.path} has ${formatDiskBytes(options.freeBytes)} free, below ${formatDiskBytes(options.need.bytes)} (${options.need.basis}); ${DEST_WHAT}. ${DEST_FIX}`;
}

/** One line when the temp dir and the local destination share a filesystem. */
export function formatSharedLowDiskLine(options: {
  path: string;
  freeBytes: number;
  temp: DiskNeed;
  destination: DiskNeed;
  plan: RunDiskPlan;
}): string {
  const total = options.temp.bytes + options.destination.bytes;
  const { what, fix } = tempPurpose(options.plan);
  return `Low disk space: ${options.path} has ${formatDiskBytes(options.freeBytes)} free, below ${formatDiskBytes(total)} (temp dir and destination share this disk: ${formatDiskBytes(options.temp.bytes)} temp for ${options.temp.basis || 'packs in flight'} + ${formatDiskBytes(options.destination.bytes)} destination for ${options.destination.basis}); ${what}. ${fix.replace(/\.$/, '')}, or free space there.`;
}

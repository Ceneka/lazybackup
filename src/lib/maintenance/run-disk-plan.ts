/**
 * Pure planner for the backup disk-space preflight: how a run uses this
 * host's temp dir (`os.tmpdir()`, i.e. `TMPDIR`) and how much a local
 * destination is expected to grow. No fs/DB imports (unit-tested table).
 *
 * The preflight warns when a filesystem looks tight (2× rule) and aborts a run
 * only when a whole archive must be written to a filesystem on this host that
 * cannot hold it even once (`archiveAbortNeeds` / `decideDiskAbort`);
 * `DISK_PREFLIGHT=warn` restores warning-only behaviour.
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
  | 'git'
  | 'linked-copy';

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
  /** Tells an archive run (`.gz`/`.age`/`.chunks.json`) from a path tree. */
  artifactPath?: string | null;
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
  'linked-copy': "pulls, verifies and decrypts the parent run's archive there first",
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
  'linked-copy': 'Point TMPDIR at a larger disk.',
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

// ---------------------------------------------------------------------------
// Abort rule: never start a run that would surely fill a filesystem to 100%.
// ---------------------------------------------------------------------------

/** `DISK_PREFLIGHT=warn` turns the abort into a warning (escape hatch). */
export const DISK_PREFLIGHT_ENV = 'DISK_PREFLIGHT';

export type DiskPreflightMode = 'abort' | 'warn';

export function parseDiskPreflightMode(value: string | null | undefined): DiskPreflightMode {
  return value?.trim().toLowerCase() === 'warn' ? 'warn' : 'abort';
}

/**
 * Temp-dir stages that write one whole archive (sized by the last packed
 * archive). Trees (`relay`, `pull`, `s3-download`) are not archives, and a
 * SQLite snapshot (`VACUUM INTO`) can be much smaller than the file.
 */
const WHOLE_ARCHIVE_STAGES: ReadonlySet<TempStageKind> = new Set<TempStageKind>([
  'archive',
  'dedup-stage',
  'git',
  'instance',
  'linked-copy',
]);

const CHUNK_MANIFEST_SUFFIX = /\.chunks\.json$/i;
const ARCHIVE_SUFFIX = /\.(gz|age)$/i;

/**
 * Last run's archive sizes, or nulls when the last run did not produce one
 * (path tree, first run, legacy row without an artifact path). A deduplicated
 * run's `totalSize` is its packed `.gz` archive, but its `artifactSize` is
 * only the new packs, so it never sizes a plain archive at the destination.
 */
export function lastArchiveSizes(last: LastRunSizes | null): {
  staged: number | null;
  landed: number | null;
} {
  const artifactPath = last?.artifactPath?.trim() ?? '';
  const manifest = CHUNK_MANIFEST_SUFFIX.test(artifactPath);
  if (!last || (!manifest && !ARCHIVE_SUFFIX.test(artifactPath))) {
    return { staged: null, landed: null };
  }
  const total = positive(last.totalSize);
  return {
    staged: total,
    landed: manifest ? total : positive(last.artifactSize) ?? total,
  };
}

/** Bytes that must fit, at 1× the estimate (null = this side never aborts). */
export type ArchiveAbortNeeds = {
  temp: number | null;
  destination: number | null;
};

/**
 * What the abort rule checks for a plan: a whole archive staged in the temp
 * dir (`totalSize`) and/or a plain (non-dedup) archive written to a local
 * destination (`artifactSize`, else `totalSize`). Deduplicated destinations,
 * streams, trees, SQLite snapshots and first runs never abort.
 */
export function archiveAbortNeeds(
  plan: RunDiskPlan,
  last: LastRunSizes | null,
  options: { localDestination: boolean }
): ArchiveAbortNeeds {
  const sizes = lastArchiveSizes(last);
  const temp =
    plan.temp === 'stage' && plan.stage && WHOLE_ARCHIVE_STAGES.has(plan.stage)
      ? sizes.staged
      : null;
  const destination =
    options.localDestination && plan.destination === 'archive' ? sizes.landed : null;
  return { temp, destination };
}

export type DiskSide = { path: string; freeBytes: number };

export type DiskAbortDecision = {
  target: 'temp' | 'destination' | 'shared';
  path: string;
  freeBytes: number;
  needBytes: number;
};

/**
 * Abort when a filesystem's free space is below the archive bytes that must
 * coexist on it: the staged plaintext and the destination archive are summed
 * when both live on the same filesystem. Unknown free space (statfs failed)
 * never aborts; neither does `DISK_PREFLIGHT=warn`.
 */
export function decideDiskAbort(input: {
  needs: ArchiveAbortNeeds;
  temp: DiskSide | null;
  destination: DiskSide | null;
  /** Temp dir and destination on one filesystem (null = unknown). */
  sameDevice: boolean | null;
  mode: DiskPreflightMode;
}): DiskAbortDecision | null {
  if (input.mode === 'warn') return null;
  const { needs, temp, destination } = input;
  if (needs.temp != null && needs.destination != null && temp && destination && input.sameDevice) {
    const needBytes = needs.temp + needs.destination;
    return temp.freeBytes < needBytes
      ? { target: 'shared', path: temp.path, freeBytes: temp.freeBytes, needBytes }
      : null;
  }
  if (needs.temp != null && temp && temp.freeBytes < needs.temp) {
    return { target: 'temp', path: temp.path, freeBytes: temp.freeBytes, needBytes: needs.temp };
  }
  if (needs.destination != null && destination && destination.freeBytes < needs.destination) {
    return {
      target: 'destination',
      path: destination.path,
      freeBytes: destination.freeBytes,
      needBytes: needs.destination,
    };
  }
  return null;
}

const ABORT_STAGE_WHAT: Partial<Record<TempStageKind, string>> = {
  archive: 'the archive this run stages there',
  'dedup-stage': 'the archive this run stages there (DEDUP_ARCHIVE_STAGING=stage)',
  git: 'the Git mirror archive this run stages there',
  instance: 'the instance archive this run stages there',
  'linked-copy': "the parent run's archive, pulled and decrypted there",
};

const ABORT_STAGE_DEDUP_FIX: Partial<Record<TempStageKind, string>> = {
  archive: ', or enable deduplicated storage (it streams without a temporary archive)',
  'dedup-stage': ', or unset DEDUP_ARCHIVE_STAGING so the run streams',
  git: ', or enable deduplicated storage (it streams without a temporary archive)',
  'linked-copy':
    ', or enable deduplicated storage on the parent and this copy (they stream without a temporary archive)',
};

const ABORT_ESCAPE = 'Set DISK_PREFLIGHT=warn to only warn.';

/** The one failure message of an aborted run (no `Low disk space:` line is added). */
export function formatDiskAbortMessage(
  decision: DiskAbortDecision,
  plan: RunDiskPlan,
  needs: ArchiveAbortNeeds
): string {
  const free = formatDiskBytes(decision.freeBytes);
  const need = formatDiskBytes(decision.needBytes);
  const kind = plan.stage ?? 'archive';
  const tempWhat = ABORT_STAGE_WHAT[kind] ?? ABORT_STAGE_WHAT.archive!;
  const tempFix = `Free space there, point TMPDIR at a larger disk (see docs/configuration.md)${
    ABORT_STAGE_DEDUP_FIX[kind] ?? ''
  }.`;
  const head = `Not enough disk space to start this run: ${decision.path}`;
  if (decision.target === 'temp') {
    return `${head} (temp dir) has ${free} free, but ${tempWhat} needs about ${need} (the size of the last archive). ${tempFix} ${ABORT_ESCAPE}`;
  }
  if (decision.target === 'destination') {
    const dedupFix =
      kind === 'instance' ? '' : ', or enable deduplicated storage (it only stores new data)';
    return `${head} (destination) has ${free} free, but the archive written there needs about ${need} (the size of the last archive). Free space there or tighten retention${dedupFix}. ${ABORT_ESCAPE}`;
  }
  return `${head} has ${free} free, but the temp dir and the destination share this disk and need ${need} together: ${formatDiskBytes(
    needs.temp ?? 0
  )} for ${tempWhat} + ${formatDiskBytes(needs.destination ?? 0)} for the archive written to the destination. ${tempFix} ${ABORT_ESCAPE}`;
}

/**
 * Disk shape of an archive linked copy (`executeLinkedCopyArchive`): the
 * parent's archive is used in place only when it is a plain archive on this
 * host; otherwise it is pulled/decrypted/materialized into the temp dir. A
 * dedup → dedup copy streams the parent's chunks (unless forced to stage).
 */
export function planLinkedCopyArchiveDiskUse(shape: {
  parentDestinationKind: 'local' | 'server' | 's3' | 'peer';
  parentArtifactPath: string;
  parentDedup: boolean;
  copyDestinationKind: 'local' | 'server' | 's3' | 'peer';
  copyDedup: boolean;
  copyEncrypted: boolean;
  dedupArchiveStaging?: 'auto' | 'stream' | 'stage';
}): RunDiskPlan {
  const destination: DestinationGrowth = shape.copyDedup ? 'dedup' : 'archive';
  const parentManifest =
    shape.parentDedup && CHUNK_MANIFEST_SUFFIX.test(shape.parentArtifactPath.trim());
  if (shape.copyDedup && parentManifest) {
    return shape.dedupArchiveStaging === 'stage'
      ? { temp: 'stage', stage: 'linked-copy', destination }
      : { temp: 'stream', destination };
  }
  const parentEncrypted = /\.age$/i.test(shape.parentArtifactPath.trim());
  const copyEncrypted = shape.copyEncrypted || shape.copyDestinationKind === 'peer';
  if (
    shape.parentDestinationKind !== 'local' ||
    parentEncrypted ||
    parentManifest ||
    (!shape.copyDedup && copyEncrypted)
  ) {
    return { temp: 'stage', stage: 'linked-copy', destination };
  }
  return { temp: shape.copyDedup ? 'stream' : 'none', destination };
}

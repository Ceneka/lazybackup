import { db } from '@/lib/db';
import { backupConfigs, backupHistory, gitRepos, peers, s3Profiles, servers } from '@/lib/db/schema';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import { prepareBackupDestination, runFailedVersionCleanup } from '@/lib/backup/destination-prep';
import { otherRunExcludes, resolveMirrorProtection } from '@/lib/backup/mirror-protection';
import { incompleteVersionNames } from '@/lib/backup/version-folders';
import {
  landLocalFileArtifact,
  prepareDirectLocalArtifact,
  type LandLocalFileArtifactResult,
} from '@/lib/backup/land-file';
import { landDedupArtifact } from '@/lib/backup/dedup-landing';
import {
  createIncrementalPathProducer,
  incrementalDestinationKey,
  normalizeIncrementalSourcePath,
} from '@/lib/backup/incremental-dedup-path';
import {
  IncrementalSourceFallbackError,
  createLocalPathSourceAdapter,
  createServerPathSourceAdapter,
  probeGnuRemoteTools,
  type PathSourceAdapter,
  type PathSourceListing,
} from '@/lib/backup/incremental-path-source';
import {
  createS3PathSourceAdapter,
  s3SourceCatalogServerId,
  type S3PathSourceListing,
} from '@/lib/backup/s3-path-source';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { configHasDedupHistory } from '@/lib/backup/dedup-history';
import {
  isChunkManifestArtifactPath,
  materializeDedupArtifact,
  openDedupArtifactSource,
  stageDedupArtifactSource,
} from '@/lib/backup/dedup-restore';
import {
  isSingleFileRestoreTree,
  restoreSingleFileLocal,
  restoreSingleFileToS3,
  restoreSingleFileToServer,
} from '@/lib/backup/single-file-restore';
import {
  fileRestoreInput,
  lazyReadable,
  restoreInputStreamOptions,
  type RestoreArtifactInput,
  type RestoreArtifactStreamInput,
} from '@/lib/backup/restore-input';
import {
  GIT_MIRROR_TEMP_PREFIX,
  createS3RestoreSink,
  restorePathStreamLocal,
  restorePathStreamRemote,
  restorePathStreamS3,
  scanPathRestoreArchive,
  type PathRestoreScan,
} from '@/lib/backup/path-stream-restore';
import {
  buildRemoteGitMirrorRestoreCommands,
  commitLocalGitMirror,
  gitMirrorRootName,
  inspectLocalGitMirrorTarget,
  remoteGitMirrorRefusal,
  unchangedGitMirrorError,
} from '@/lib/backup/git-mirror-restore';
import { streamFileToCommandInput, streamFileToRemoteCommand } from '@/lib/ssh/stream-command';
import { stripChunkManifestSuffix } from '@/lib/dedup/suffix';
import { extractTarGzArchive, type ExtractedArchive } from './tar-extract';
import {
  guardEmptyDatabase,
  guardEmptySource,
  type SourceSymlinkPolicy,
} from '@/lib/backup/empty-source-guard';
import {
  composeSourceFilters,
  hasIncludePathLines,
  parseIncludePaths,
} from '@/lib/backup/include-paths';
import {
  checkIncludePaths,
  evaluateIncludePathsProbe,
} from '@/lib/backup/include-paths-guard';
import { materializeLocalArtifact, packLocalPathArchive } from '@/lib/backup/materialize';
import { packGitMirror } from '@/lib/git/mirror';
import { landGitMirrorDedup } from '@/lib/backup/git-dedup-source';
import { packLazybackupInstance } from '@/lib/backup/instance-export';
import {
  archiveFileNameForDatabase,
  databaseArtifactEngine,
  cleanupLocalDbTmpDir,
  connectionFromConfig,
  restoreDatabaseNameError,
  packDatabaseDumpLocal,
  packDatabaseDumpRemote,
  streamDatabaseDumpLocal,
  streamDatabaseDumpRemote,
  restoreDatabaseLocal,
  restoreDatabaseRemote,
  type DumpOptions,
} from '@/lib/database';
import { probeDatabaseDump } from '@/lib/database/dump-probe';
import { parseObjectCounts } from '@/lib/database/object-counts';
import {
  cleanupLocalDockerTmpDir,
  DockerVolumeArchiveError,
  packDockerVolume,
  packDockerVolumeLocal,
  streamDockerVolume,
  streamDockerVolumeLocal,
  restoreDockerVolume,
  restoreDockerVolumeLocal,
} from '@/lib/docker/volumes';
import {
  ageEncryptedFileName,
  decryptLocalFile,
  encryptReadableStream,
  isAgeEncryptedPath,
  stripAgeExtension,
} from '@/lib/crypto/files';
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  diskSpaceInfo,
  lastSuccessfulRunSizeBytes,
  runDiskSpacePreflight,
  type DiskDeviceFn,
  type DiskSpacePreflightResult,
  type DiskStatfsFn,
} from '@/lib/maintenance/disk-space';
import {
  DISK_PREFLIGHT_ENV,
  parseDiskPreflightMode,
  planLinkedCopyArchiveDiskUse,
  type LastRunSizes,
} from '@/lib/maintenance/run-disk-plan';
import {
  chooseDedupArchiveMode,
  chooseDedupRestoreMode,
  DEDUP_ARCHIVE_STAGING_ENV,
  parseDedupArchiveStaging,
  type DedupArchiveModeDecision,
} from './dedup-archive-mode';
import { landStreamedDedupArchive } from './dedup-archive-stream';
import { downloadPeerObject } from '@/lib/peer/client';
import { assertRestoreArtifact } from './changed-artifact';
import {
  downloadFile,
  acquireS3Client,
  downloadPrefix,
  formatS3ArtifactPath,
  parseS3ArtifactPath,
  uploadDirectory,
  uploadFile,
  withS3Client,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  connectToServer,
  getBackupTransportCapabilities,
  pullFileFromRemote,
  resolvePrivateKeyForServer,
  resolvePrivateKeyForSshKeyId,
  writeTemporarySshIdentityFile,
  type ConnectToServerOptions,
} from '@/lib/ssh';
import {
  cleanupEphemeralCredentials,
  ensureRemoteDirectory,
  generateEphemeralEd25519KeyPair,
  handshakeEphemeralDestination,
  installEphemeralAuthorizedKey,
  probeSourceCanReachDest,
  removeEphemeralAuthorizedKey,
  runEphemeralDirectRsync,
  uploadEphemeralCredentials,
} from '@/lib/ssh/ephemeral';
import {
  assertLocalRsyncMetadataSupport,
  assertRemoteRsyncMetadataSupport,
  buildRsyncArgv,
  formatRshArgument,
  rsyncMetadataMissingRsyncError,
  runRsync,
  sshCliArgv,
} from '@/lib/ssh/rsync';
import { localRsyncOperand } from '@/lib/ssh/remote-operand';
import { assertNotRestrictedShell } from '@/lib/ssh/restricted-shell';
import { transferWarnings } from '@/lib/ssh/rsync-output';
import { SSH_TRANSFER_LOG_LINE, pushFileOverSsh } from '@/lib/ssh/push-file';
import { checkRemoteHasTar, pullTreeOverSsh, pushTreeOverSsh } from './ssh-tar-transfer';
import { pullTreeWithScp } from './scp-fallback';
import { addOverlapExclude, findPathOverlap, overlapExcludeLog } from './path-overlap';
import {
  detectSingleFileSource,
  recordSingleFileSource,
  singleFileInTree,
  singleFileOrTree,
  unwrapNestedServerTree,
} from './path-source-kind';
import { preserveMetadataCombinationIssue } from './preserve-metadata';
import {
  captureLocalExistingDirMetadata,
  captureRemoteExistingDirMetadata,
  implicitParentSelectionPaths,
  restoreLocalExistingDirMetadata,
  restoreRemoteExistingDirMetadata,
} from './restore-dir-metadata';
import { findLocalLinkDest, formatVersionTimestamp } from '@/lib/backup/version-dirs';
import { findRemoteLinkDest } from '@/lib/backup/remote-version-dirs';
import { getAppTimezone } from '@/lib/settings/timezone';
import { unchangedSkipEligible } from '@/lib/backup/unchanged-skip';
import { applyDestinationRetention } from '@/lib/backup/retention-apply';
import {
  buildLinkedCopyLogHeader,
  deriveLinkedCopySource,
  LINKED_COPY_INSTANCE_PARENT_MESSAGE,
  type LinkedCopyLogInfo,
} from '@/lib/backup/linked-copy';
import { formatArchiveSelfTest } from '@/lib/backup/verify-artifact';
import type { ArtifactInspection } from '@/lib/backup/artifact-inspect';
import {
  assertLocalDestinationPath,
  assertLocalSourcePath,
  assertRestorableLocalTarget,
  assertRestorableRemoteTarget,
} from '@/lib/backup/local-paths';
import { detectRunningInContainer } from '@/lib/backup/container-env';
import { localSourceNotAccessibleMessage } from '@/lib/backup/container-env-text';
import {
  ContainerStopError,
  type ContainerStartFailure,
  type PersistedStoppedContainers,
} from '@/lib/docker/stop-containers';
import {
  beginContainerStopsForRun,
  connectSourceForStop,
  releaseContainerStops,
} from '@/lib/backup/stop-containers-run';
import {
  INSTANCE_PASSPHRASE_REQUIRED_MESSAGE,
  instanceBackupNeedsPassphrase,
} from '@/lib/backup/instance-passphrase';
import type { RetentionAgeUnit } from './file-retention';
import { assertCanStartBackup, beginRestore, withBackupStartLock } from './concurrent-run';
import { assertTransferServersHaveKeys } from './assert-transfer-keys';
import { resolveRestoreHost, type ResolvedRestoreHost } from './restore-target';
import {
  databaseTargetIsRetarget,
  resolveRestoreDatabaseConnection,
  type RestoreDatabaseTarget,
} from './database-restore-target';
import {
  buildRestoreSnapshot,
  effectiveRestoreConfig,
  parseRestoreSnapshot,
  resolveDbRestoreConnection,
  type DbRestoreConnectionConfig,
  type EffectiveRestoreConfig,
  type RestoreConfigSnapshot,
} from './restore-snapshot';
import {
  mapAgeDecryptError,
  mapS3DownloadError,
  restoreRequestError,
  translateRestoreWriteError,
} from './restore-errors';
import { removeTree } from './remove-tree';
import { formatBandwidthLimit } from './bandwidth';
import {
  buildRemotePathKindCommand,
  parseRemotePathKind,
} from './remote-path-probe';
import { createBackupHistoryEntry, updateBackupHistoryFailure, updateBackupHistorySuccess } from './history';
import {
  acquireRunControl,
  cancellationErrorFromSignal,
  type RunControlHandle,
} from './run-control';
import { appendLiveLog, beginLiveRun, setLivePhase } from '@/lib/events/run-live-log';
import { errorSnippet } from './error-snippet';
import {
  buildSkippedSymlinkWarning,
  buildLifecycleCommandLog,
  combineBackupLog,
  isArchiveTransferMethod,
  LOG_SECTION,
  parseArchiveTransferStats,
} from './log-format';
import {
  formatPreBackupFailureError,
  runPreBackupCommands,
  type PreBackupCommandResult,
} from './pre-backup';
import {
  buildLifecycleEnvPrefix,
  formatLifecycleCommandBudget,
  formatLifecycleFailureLines,
  ON_FAILURE_COMMAND_TIMEOUT_MS,
  POST_BACKUP_COMMAND_TIMEOUT_MS,
  runLifecycleCommands,
  type LifecycleCommandExecutor,
  type LifecycleCommandLabel,
  type LifecycleCommandStatus,
} from './lifecycle-commands';
import { exec, execFile } from 'child_process';
import { createReadStream } from 'fs';
import { eq } from 'drizzle-orm';
import * as fs from 'fs/promises';
import * as os from 'os';
import { Transform, pipeline as streamPipeline } from 'stream';
import * as path from 'path';
import { promisify } from 'util';
import { parseRsyncOutput } from '../utils/rsync-parser';
import {
  streamCommandOutput,
  streamRemoteCommandOutput,
  type SshCommandTarget,
} from '@/lib/ssh/stream-command';
import {
  createFullTarPathProducer,
  probeFullTarLocalSource,
  probeFullTarRemoteSource,
  type FullTarSource,
} from '@/lib/backup/full-tar-dedup-path';
import {
  normalizeSelectionPaths,
  stageArchiveSelectionWithHandle,
  type ArchiveContentHandle,
  type BuildIndexParams,
  type SelectionStageResult,
} from '@/lib/backup/archive-content';
import {
  copyS3TreeSelection,
  downloadS3TreeSelection,
  expandRootTreeSelection,
  openS3TreeLocation,
  runRsyncSelected,
  S3_TREE_RESTORE_NOTE,
  S3_TREE_RESTORE_RSYNC_FLAGS,
  validateTreeSelection,
  type TreeLocation,
} from '@/lib/backup/tree-files';

/**
 * Stream or stage a deduplicated Docker volume / database archive: stage in
 * the temp dir only when it clearly has room for this config's last run.
 */
async function decideDedupArchiveMode(
  configId: string,
  what: string
): Promise<DedupArchiveModeDecision> {
  const tmpDir = os.tmpdir();
  const setting = parseDedupArchiveStaging(process.env[DEDUP_ARCHIVE_STAGING_ENV]);
  const [estimateBytes, usage] =
    setting === 'auto'
      ? await Promise.all([
          lastSuccessfulRunSizeBytes(configId).catch(() => null),
          diskSpaceInfo(tmpDir),
        ])
      : [null, null];
  return chooseDedupArchiveMode({
    setting,
    tmpFreeBytes: usage?.freeBytes ?? null,
    estimateBytes,
    tmpDir,
    what,
  });
}

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;
type GitRepoRow = typeof gitRepos.$inferSelect;

export type BackupConfigWithEndpoints = {
  id: string;
  sourceKind?: 'local' | 'server' | 's3' | 'git' | null;
  serverId?: string | null;
  sourceS3ProfileId?: string | null;
  sourceGitRepoId?: string | null;
  destinationKind?: 'local' | 'server' | 's3' | 'peer' | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  /** Set on linked copies; parent config id (never changed after creation). */
  copyOfConfigId?: string | null;
  name: string;
  sourceType?: 'path' | 'docker_volume' | 'database' | 'lazybackup_instance' | 'git_repo' | null;
  sourcePath: string;
  destinationPath: string;
  schedule: string;
  excludePatterns?: string | null;
  /** Only these paths under the source, one per line (path local/server). */
  includePaths?: string | null;
  preBackupCommands?: string | null;
  /** Runs after a successful run; a failing hook never fails the backup. */
  postBackupCommands?: string | null;
  /** Runs on failure/time limit; on an operator cancel only when pre-backup commands had started. */
  onFailureCommands?: string | null;
  dbEngine?: 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | null;
  dbClient?: 'native' | 'docker' | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbPort?: number | null;
  dbUser?: string | null;
  dbPassword?: string | null;
  instanceBackupPassphrase?: string | null;
  enabled: boolean;
  enableEncryption?: boolean | null;
  /** Destination-side content-defined chunk deduplication. */
  enableDedup?: boolean | null;
  deleteExtraneous?: boolean | null;
  /** Plain path trees: preserved hard links, ACLs, xattrs, sparse files and numeric ids. */
  preserveMetadata?: boolean | null;
  /** Run even when the source is unexpectedly empty (empty-source guard). */
  allowEmptySource?: boolean | null;
  /** Container names stopped while a path/docker_volume source is copied. */
  stopContainers?: string[] | null;
  /** Docker volumes only: stop every running container that uses the volume. */
  stopVolumeContainers?: boolean | null;
  /** Optional transfer cap in KiB/s (rsync --bwlimit unit); null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Optional wall-clock limit in minutes; null/undefined = no limit. */
  runTimeoutMinutes?: number | null;
  enableVersioning: boolean;
  versionsToKeep?: number | null;
  versionRetentionMode?: 'count' | 'gfs' | null;
  gfsKeepDaily?: number | null;
  gfsKeepWeekly?: number | null;
  gfsKeepMonthly?: number | null;
  enableFileRetention?: boolean | null;
  retentionMaxAge?: number | null;
  retentionMaxAgeUnit?: RetentionAgeUnit | null;
  retentionMinKeep?: number | null;
  server?: ServerRow | null;
  destinationServer?: ServerRow | null;
  sourceS3Profile?: S3ProfileRow | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
  sourceGitRepo?: GitRepoRow | null;
  /**
   * Linked copy run: set by the copy runner on the synthetic transfer config so
   * the log names the parent run. Not a DB column.
   */
  linkedCopy?: LinkedCopyLogInfo | null;
};

function toS3ProfileConfig(row: S3ProfileRow): S3ProfileConfig {
  return {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.accessKeyId,
    secretAccessKey: row.secretAccessKey,
    forcePathStyle: row.forcePathStyle,
    allowPrivateEndpoint: row.allowPrivateEndpoint,
  };
}

function expandLocalPath(dest: string): string {
  return assertLocalSourcePath(dest);
}

/**
 * Top-level folder name for a path archive staged in a temp dir (server/S3 source).
 * It must not depend on the random mkdtemp name: every tar header embeds it, so a
 * per-run name changes every header and defeats dedup (and unchanged-upload skip).
 */
export function stableArchiveRootName(sourcePath: string, fallback: string): string {
  const base = path.posix.basename(sourcePath.replace(/\\/g, '/').replace(/\/+$/, ''));
  if (!base || base === '.' || base === '..' || /[\0]/.test(base)) return fallback;
  return base;
}

function slugifyArchiveBase(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'backup';
}

type BackupSourceKind = 'local' | 'server' | 's3' | 'git';
type BackupSourceType =
  | 'path'
  | 'docker_volume'
  | 'database'
  | 'lazybackup_instance'
  | 'git_repo';

/**
 * Pre-backup commands exist to quiesce an application on the source host.
 * S3/Git sources have no such host, and instance backups must never execute
 * stale commands left on the config (they would mutate the very data packed).
 */
export function shouldRunPreBackupCommands(
  sourceKind: BackupSourceKind,
  sourceType: BackupSourceType
): boolean {
  if (sourceKind === 's3' || sourceKind === 'git') return false;
  return sourceType !== 'lazybackup_instance';
}

/**
 * Volume and database archives land through `landLocalFileArtifact`, producing
 * methods like `docker-file-local` / `database-file-local`. Instance packs do
 * the same with `lazybackup-instance-*`. `combineBackupLog` checks "local"
 * before "docker"/"database" and before the instance label, which would
 * otherwise show a misleading header; collapse both to their section names for
 * the log while keeping the stored method.
 */
export function transferLogMethod(method: string): string {
  if (method.startsWith('docker')) return 'docker';
  if (method.startsWith('database')) return 'database';
  if (method.startsWith('lazybackup-instance')) return 'lazybackup-instance';
  return method;
}

function normalizeServer(server: ServerRow) {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}


export type RestoreEndpointRows = {
  destinationServer: ServerRow | null;
  destinationS3Profile: S3ProfileRow | null;
  destinationPeer: PeerRow | null;
  sourceServer: ServerRow | null;
  sourceS3Profile: S3ProfileRow | null;
};

/**
 * Resolve endpoint rows using the run snapshot ids. Falls back to the nested
 * live-config relations when the id is unchanged (or the row is legacy).
 */
export async function loadRestoreEndpointRows(
  config: BackupConfigWithEndpoints,
  effective: EffectiveRestoreConfig
): Promise<RestoreEndpointRows> {
  const sameId = (a: string | null | undefined, b: string | null | undefined) =>
    (a ?? null) === (b ?? null);

  const destinationServer =
    effective.destinationKind !== 'server' || !effective.destinationServerId
      ? null
      : sameId(effective.destinationServerId, config.destinationServerId)
        ? config.destinationServer ?? null
        : await db.query.servers.findFirst({
            where: eq(servers.id, effective.destinationServerId),
          }) ?? null;

  const destinationS3Profile =
    effective.destinationKind !== 's3' || !effective.destinationS3ProfileId
      ? null
      : sameId(effective.destinationS3ProfileId, config.destinationS3ProfileId)
        ? config.destinationS3Profile ?? null
        : await db.query.s3Profiles.findFirst({
            where: eq(s3Profiles.id, effective.destinationS3ProfileId),
          }) ?? null;

  const destinationPeer =
    effective.destinationKind !== 'peer' || !effective.destinationPeerId
      ? null
      : sameId(effective.destinationPeerId, config.destinationPeerId)
        ? config.destinationPeer ?? null
        : await db.query.peers.findFirst({
            where: eq(peers.id, effective.destinationPeerId),
          }) ?? null;

  const sourceServer =
    effective.sourceKind !== 'server' || !effective.serverId
      ? null
      : sameId(effective.serverId, config.serverId)
        ? config.server ?? null
        : await db.query.servers.findFirst({
            where: eq(servers.id, effective.serverId),
          }) ?? null;

  const sourceS3Profile =
    effective.sourceKind !== 's3' || !effective.sourceS3ProfileId
      ? null
      : sameId(effective.sourceS3ProfileId, config.sourceS3ProfileId)
        ? config.sourceS3Profile ?? null
        : await db.query.s3Profiles.findFirst({
            where: eq(s3Profiles.id, effective.sourceS3ProfileId),
          }) ?? null;

  return {
    destinationServer,
    destinationS3Profile,
    destinationPeer,
    sourceServer,
    sourceS3Profile,
  };
}

/**
 * Database connection fields of a copy's parent. The copy row intentionally
 * stores no source credentials, so restores of a copy run read these instead.
 */
async function loadParentRestoreDbConfig(
  parentConfigId: string
): Promise<DbRestoreConnectionConfig | null> {
  const parent = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, parentConfigId),
    columns: {
      dbEngine: true,
      dbClient: true,
      dbContainer: true,
      dbHost: true,
      dbPort: true,
      dbUser: true,
      dbPassword: true,
    },
  });
  if (!parent) return null;
  return {
    dbEngine: parent.dbEngine ?? null,
    dbClient: parent.dbClient ?? null,
    dbContainer: parent.dbContainer ?? null,
    dbHost: parent.dbHost ?? null,
    dbPort: parent.dbPort ?? null,
    dbUser: parent.dbUser ?? null,
    dbPassword: parent.dbPassword ?? null,
  };
}

/** Lock a restore of one history row; 409 while it/its config is busy. */
async function withHistoryRestoreLock<T>(
  historyId: string,
  fn: () => Promise<T>
): Promise<T> {
  const entry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    columns: { id: true, status: true, configId: true, configSnapshot: true },
  });
  if (!entry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }
  // A copy run restores the *parent's* source: reserve the parent so neither a
  // parent run nor another restore can write the same target concurrently.
  const snapshot = parseHistoryRestoreSnapshot(entry.configSnapshot);
  const release = await beginRestore({
    historyId: entry.id,
    configId: entry.configId,
    relatedConfigIds: snapshot?.copyOfConfigId ? [snapshot.copyOfConfigId] : [],
  });
  try {
    return await fn();
  } finally {
    release();
  }
}

function parseHistoryRestoreSnapshot(value: string | null | undefined): RestoreConfigSnapshot | null {
  return parseRestoreSnapshot(value);
}

export function assertHistoryArtifactRestorable(entry: {
  artifactRemoved?: boolean | null;
  artifactRemovedReason?: string | null;
}): void {
  if (!entry.artifactRemoved) return;
  const reason = entry.artifactRemovedReason?.trim();
  throw restoreRequestError(
    reason
      ? /retention/i.test(reason)
        ? `artifact removed by retention (${reason})`
        : `This backup is no longer available: ${reason}`
      : 'artifact removed by retention',
    'artifact-removed'
  );
}

/** How a path copy differs between a backup run and a restore. */
type PathCopyMode = {
  /** Restore: compare contents, not size and date (rsync --checksum). */
  restore?: boolean;
  /** Backup: a few files that vanish while they are read only warn. */
  allowVanished?: boolean;
  /** The source is one file: copy it into the destination folder. */
  sourceIsFile?: boolean;
};

/** rsync argv for the source side: folder contents, or one file (a link is followed). */
function rsyncSourceArgs(
  source: string,
  mode: PathCopyMode,
  excludePatterns: string[],
  additionalOptions: string[] = []
) {
  return mode.sourceIsFile
    ? {
        sourcePath: source,
        additionalOptions: ['--copy-links', ...additionalOptions],
        checksum: mode.restore,
      }
    : {
        sourcePath: source.endsWith('/') ? source : `${source}/`,
        excludePatterns,
        additionalOptions,
        checksum: mode.restore,
      };
}

async function sshRshForIdentity(port: number, keyPath: string): Promise<string> {
  return formatRshArgument(await sshCliArgv({ port, keyPath }));
}

export async function pullPathFromServer(options: {
  ssh: Awaited<ReturnType<typeof connectToServer>>;
  server: ServerRow;
  remotePath: string;
  localDestination: string;
  keyPath: string;
  excludePatterns: string[];
  deleteExtraneous?: boolean;
  /** rsync rules for destination entries `--delete` must keep. */
  protectFilters?: string[];
  /** Previous version (`../<version>`) to hard-link unchanged files from. */
  linkDest?: string | null;
  /** Optional transfer cap in KiB/s. */
  bandwidthLimitKbps?: number | null;
  /** Add rsync -H -A -X -S --numeric-ids and require ACL/xattr support on both ends. */
  preserveMetadata?: boolean;
  /** Abort the transfer (run cancelled). */
  signal?: AbortSignal;
} & PathCopyMode): Promise<{ stdout: string; stderr: string; method: 'rsync' | 'scp' | 'ssh' }> {
  const { rsyncAvailable, scpAvailable, restrictedShell } =
    await getBackupTransportCapabilities(options.ssh);
  assertNotRestrictedShell(restrictedShell);
  const serverLabel = `source server ${
    options.server.name?.trim() || options.server.host
  }`;
  if (options.preserveMetadata) {
    if (!rsyncAvailable) throw rsyncMetadataMissingRsyncError(serverLabel);
    await assertLocalRsyncMetadataSupport();
    await assertRemoteRsyncMetadataSupport(options.ssh, serverLabel);
  }
  const rsh = await sshRshForIdentity(options.server.port, options.keyPath);

  if (rsyncAvailable) {
    const result = await runRsync(
      buildRsyncArgv({
        ...rsyncSourceArgs(
          await localRsyncOperand(options.server, options.remotePath),
          options,
          options.excludePatterns
        ),
        destinationPath: options.localDestination,
        rsh,
        deleteExtraneous: options.deleteExtraneous,
        protectFilters: options.protectFilters,
        preserveMetadata: options.preserveMetadata,
        linkDest: options.linkDest,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
      }),
      { signal: options.signal, allowVanished: options.allowVanished }
    );
    return { stdout: result.stdout, stderr: result.stderr, method: 'rsync' };
  }

  if (options.sourceIsFile) {
    const name = path.posix.basename(options.remotePath);
    const localPath = path.join(options.localDestination, name);
    const pulled = await pullFileFromRemote({
      remotePath: options.remotePath,
      localPath,
      username: options.server.username,
      host: options.server.host,
      port: options.server.port,
      identityKeyPath: options.keyPath,
      rsyncAvailable,
      scpAvailable,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      signal: options.signal,
    });
    const { size } = await fs.stat(localPath);
    return {
      stdout: `Number of files: 1 (reg: 1)\nTotal file size: ${size} bytes\nTotal transferred file size: ${size} bytes`,
      stderr: pulled.stderr,
      method: 'scp',
    };
  }

  if (await checkRemoteHasTar(options.ssh)) {
    const result = await pullTreeOverSsh({
      target: {
        username: options.server.username,
        host: options.server.host,
        port: options.server.port,
        identityKeyPath: options.keyPath,
      },
      remotePath: options.remotePath,
      localDestination: options.localDestination,
      excludePatterns: options.excludePatterns,
      deleteExtraneous: options.deleteExtraneous,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      allowVanished: options.allowVanished,
      signal: options.signal,
    });
    return { ...result, method: 'ssh' };
  }

  if (!scpAvailable) {
    throw new Error(
      `Cannot pull: ${serverLabel} has neither rsync nor tar, and the SCP client was not found on this machine. Install rsync on the server.`
    );
  }
  return { ...(await pullTreeWithScp(options)), method: 'scp' };
}

async function probeRemotePathKind(
  ssh: Awaited<ReturnType<typeof connectToServer>>,
  remotePath: string
): Promise<'file' | 'dir' | 'missing'> {
  const probe = await ssh.execCommand(buildRemotePathKindCommand(remotePath));
  return parseRemotePathKind(probe.stdout);
}

function assertServerDestPullable(
  server: ServerRow | null | undefined
): ServerRow {
  if (!server) {
    throw new Error('Destination server is missing; cannot pull the restore artifact');
  }
  if (server.authType !== 'key') {
    throw new Error(
      `Restore from this SSH destination needs an SSH key on ${server.name?.trim() || 'the dest server'} (password-only cannot pull the artifact).`
    );
  }
  return server;
}

/**
 * Pull a dest-server artifact (file or directory tree) onto this host.
 */
async function pullServerDestinationArtifact(options: {
  artifactPath: string;
  destinationServer?: ServerRow | null;
  preserveMetadata?: boolean;
  signal?: AbortSignal;
}): Promise<{ localPath: string; tempDir: string }> {
  options.signal?.throwIfAborted();
  const server = assertServerDestPullable(options.destinationServer);
  const serverConfig = normalizeServer(server);
  let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-ssh-restore-'));

  try {
    ssh = await connectToServer(
      serverConfig,
      options.signal ? { signal: options.signal } : undefined
    );
    const privateKey = await resolvePrivateKeyForServer(serverConfig);
    const { path: keyPath, cleanup } = await writeTemporarySshIdentityFile(privateKey);
    cleanupIdentity = cleanup;

    options.signal?.throwIfAborted();
    const kind = await probeRemotePathKind(ssh, options.artifactPath);
    if (kind === 'missing') {
      throw new Error(`Backup artifact not found on dest server: ${options.artifactPath}`);
    }

    if (kind === 'dir') {
      const localPath = path.join(
        tempDir,
        path.basename(options.artifactPath.replace(/\/+$/, '')) || 'tree'
      );
      await fs.mkdir(localPath, { recursive: true });
      await pullPathFromServer({
        ssh,
        server,
        remotePath: options.artifactPath,
        localDestination: localPath,
        keyPath,
        excludePatterns: [],
        preserveMetadata: options.preserveMetadata,
        signal: options.signal,
      });
      return { localPath, tempDir };
    }

    const localPath = path.join(tempDir, path.basename(options.artifactPath) || 'artifact');
    const { rsyncAvailable, scpAvailable, restrictedShell } =
      await getBackupTransportCapabilities(ssh);
    assertNotRestrictedShell(restrictedShell);
    await pullFileFromRemote({
      remotePath: options.artifactPath,
      localPath,
      username: server.username,
      host: server.host,
      port: server.port,
      identityKeyPath: keyPath,
      rsyncAvailable,
      scpAvailable,
      signal: options.signal,
    });
    return { localPath, tempDir };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await cleanupIdentity?.();
    ssh?.dispose();
  }
}

async function resolveRestoreTargetServerRow(
  host: ResolvedRestoreHost,
  original: ServerRow | null | undefined
): Promise<ServerRow> {
  if (host.kind !== 'server' || !host.serverId) {
    throw new Error('Source server is missing; cannot restore onto a remote host');
  }
  const originalMatch = original && original.id === host.serverId ? original : null;
  const row =
    originalMatch ||
    (await db.query.servers.findFirst({
      where: eq(servers.id, host.serverId),
    }));
  if (!row) {
    throw new Error(`Target server not found: ${host.serverId}`);
  }
  if (row.authType !== 'key') {
    throw new Error(
      `Restore onto ${row.name?.trim() || 'the target server'} needs SSH key authentication (password-only cannot push the artifact).`
    );
  }
  return row;
}

function restoreRetargetHostError(serverName: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `Restore on ${serverName} failed using this job’s connection settings (credentials or docker may not exist on the new host): ${detail}`
  );
}

export async function pushPathToServer(options: {
  ssh: Awaited<ReturnType<typeof connectToServer>>;
  server: ServerRow;
  localSource: string;
  remoteDestination: string;
  keyPath: string;
  excludePatterns: string[];
  deleteExtraneous?: boolean;
  /** rsync rules for destination entries `--delete` must keep. */
  protectFilters?: string[];
  /** Previous version (`../<version>`) to hard-link unchanged files from. */
  linkDest?: string | null;
  /** Optional transfer cap in KiB/s. */
  bandwidthLimitKbps?: number | null;
  /** Add rsync -H -A -X -S --numeric-ids and require ACL/xattr support on both ends. */
  preserveMetadata?: boolean;
  /** Extra rsync flags. */
  additionalOptions?: string[];
  /** Files already at the target keep their mode when the server has no rsync. */
  keepExistingModes?: boolean;
  /** Abort the transfer (run cancelled). */
  signal?: AbortSignal;
} & PathCopyMode): Promise<{ stdout: string; stderr: string; method: 'rsync' | 'ssh' }> {
  const { rsyncAvailable, restrictedShell } =
    await getBackupTransportCapabilities(options.ssh);
  assertNotRestrictedShell(restrictedShell);
  const serverLabel = `destination server ${
    options.server.name?.trim() || options.server.host
  }`;
  if (options.preserveMetadata) {
    if (!rsyncAvailable) throw rsyncMetadataMissingRsyncError(serverLabel);
    await assertLocalRsyncMetadataSupport();
    await assertRemoteRsyncMetadataSupport(options.ssh, serverLabel);
  }
  await ensureRemoteDirectory(options.ssh, options.remoteDestination);

  if (rsyncAvailable) {
    const result = await runRsync(
      buildRsyncArgv({
        ...rsyncSourceArgs(options.localSource, options, options.excludePatterns, options.additionalOptions),
        destinationPath: await localRsyncOperand(options.server, options.remoteDestination),
        rsh: await sshRshForIdentity(options.server.port, options.keyPath),
        deleteExtraneous: options.deleteExtraneous,
        protectFilters: options.protectFilters,
        preserveMetadata: options.preserveMetadata,
        linkDest: options.linkDest,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
      }),
      { signal: options.signal, allowVanished: options.allowVanished }
    );
    return { stdout: result.stdout, stderr: result.stderr, method: 'rsync' };
  }

  const target = {
    username: options.server.username,
    host: options.server.host,
    port: options.server.port,
    identityKeyPath: options.keyPath,
  };
  if (options.sourceIsFile) {
    const result = await pushFileOverSsh({
      target,
      localPath: options.localSource,
      remotePath: `${options.remoteDestination.replace(/\/+$/, '')}/${path.basename(options.localSource)}`,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      signal: options.signal,
    });
    return { ...result, method: 'ssh' };
  }
  if (!(await checkRemoteHasTar(options.ssh))) {
    throw new Error(
      `Cannot push: ${serverLabel} has neither rsync nor tar. Install rsync on the server.`
    );
  }
  const result = await pushTreeOverSsh({ ...options, target });
  return { ...result, method: 'ssh' };
}

export async function localPathCopy(
  sourcePath: string,
  destinationPath: string,
  excludePatterns: string[],
  deleteExtraneous?: boolean,
  linkDest?: string | null,
  bandwidthLimitKbps?: number | null,
  signal?: AbortSignal,
  preserveMetadata?: boolean,
  mode: PathCopyMode = {},
  protectFilters?: string[],
  additionalOptions?: string[]
): Promise<{ stdout: string; stderr: string }> {
  if (preserveMetadata) await assertLocalRsyncMetadataSupport();
  await fs.mkdir(destinationPath, { recursive: true });
  return runRsync(
    buildRsyncArgv({
      ...rsyncSourceArgs(sourcePath, mode, excludePatterns, additionalOptions),
      destinationPath,
      deleteExtraneous,
      protectFilters,
      preserveMetadata,
      linkDest,
      bandwidthLimitKbps,
    }),
    { signal, allowVanished: mode.allowVanished }
  );
}

export type ServerToServerMode = 'direct' | 'relay';

export type ServerToServerTransferResult = {
  stdout: string;
  stderr: string;
  mode: ServerToServerMode;
  /** Why the relay was used. Only set when mode === 'relay'. */
  reason?: string;
};

/** Injectable seams so unit tests never touch SSH, ssh-keygen, or the network. */
export type S2sTransferDeps = {
  connectToServer: typeof connectToServer;
  generateKeyPair: typeof generateEphemeralEd25519KeyPair;
  installKey: typeof installEphemeralAuthorizedKey;
  removeKey: typeof removeEphemeralAuthorizedKey;
  probeReachable: typeof probeSourceCanReachDest;
  uploadCredentials: typeof uploadEphemeralCredentials;
  cleanupCredentials: typeof cleanupEphemeralCredentials;
  handshake: typeof handshakeEphemeralDestination;
  directRsync: typeof runEphemeralDirectRsync;
  ensureDir: typeof ensureRemoteDirectory;
  resolveKey: typeof resolvePrivateKeyForServer;
  writeIdentity: typeof writeTemporarySshIdentityFile;
  pullPath: typeof pullPathFromServer;
  pushPath: typeof pushPathToServer;
};

const defaultS2sTransferDeps: S2sTransferDeps = {
  connectToServer,
  generateKeyPair: generateEphemeralEd25519KeyPair,
  installKey: installEphemeralAuthorizedKey,
  removeKey: removeEphemeralAuthorizedKey,
  probeReachable: probeSourceCanReachDest,
  uploadCredentials: uploadEphemeralCredentials,
  cleanupCredentials: cleanupEphemeralCredentials,
  handshake: handshakeEphemeralDestination,
  directRsync: runEphemeralDirectRsync,
  ensureDir: ensureRemoteDirectory,
  resolveKey: resolvePrivateKeyForServer,
  writeIdentity: writeTemporarySshIdentityFile,
  pullPath: pullPathFromServer,
  pushPath: pushPathToServer,
};

/** Mirror the file through this host: pull to a temp dir, then push to dest. */
async function relayServerToServer(
  options: {
    sourceServer: ServerRow;
    destServer: ServerRow;
    sourcePath: string;
    destPath: string;
    excludePatterns: string[];
    deleteExtraneous?: boolean;
    protectFilters?: string[];
    preserveMetadata?: boolean;
    linkDest?: string | null;
    bandwidthLimitKbps?: number | null;
    sourceIsFile?: boolean;
    allowVanished?: boolean;
    sourceSsh: Awaited<ReturnType<typeof connectToServer>>;
    destSsh: Awaited<ReturnType<typeof connectToServer>>;
    signal?: AbortSignal;
  },
  deps: S2sTransferDeps
): Promise<{ stdout: string; stderr: string }> {
  const sourceConfig = normalizeServer(options.sourceServer);
  const destConfig = normalizeServer(options.destServer);
  const relayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-relay-'));
  let pullWarnings = '';
  try {
    const sourceKey = await deps.resolveKey(sourceConfig);
    const { path: sourceKeyPath, cleanup: cleanupSourceKey } =
      await deps.writeIdentity(sourceKey);
    try {
      const pull = await deps.pullPath({
        ssh: options.sourceSsh,
        server: options.sourceServer,
        remotePath: options.sourcePath,
        localDestination: relayDir,
        keyPath: sourceKeyPath,
        excludePatterns: options.excludePatterns,
        preserveMetadata: options.preserveMetadata,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        sourceIsFile: options.sourceIsFile,
        allowVanished: options.allowVanished,
        signal: options.signal,
      });
      pullWarnings = transferWarnings(pull.stdout);
    } finally {
      await cleanupSourceKey();
    }

    options.signal?.throwIfAborted();
    const destKey = await deps.resolveKey(destConfig);
    const { path: destKeyPath, cleanup: cleanupDestKey } =
      await deps.writeIdentity(destKey);
    try {
      const push = await deps.pushPath({
        ssh: options.destSsh,
        server: options.destServer,
        localSource: relayDir,
        remoteDestination: options.destPath,
        keyPath: destKeyPath,
        excludePatterns: [],
        // The relay folder holds only the one file: a mirror push would delete
        // everything else in the destination folder.
        deleteExtraneous: options.sourceIsFile ? false : options.deleteExtraneous,
        protectFilters: options.sourceIsFile ? [] : options.protectFilters,
        preserveMetadata: options.preserveMetadata,
        linkDest: options.linkDest,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        signal: options.signal,
      });
      return {
        stdout: [pullWarnings, push.stdout].filter(Boolean).join('\n'),
        stderr: push.stderr,
      };
    } finally {
      await cleanupDestKey();
    }
  } finally {
    await fs.rm(relayDir, { recursive: true, force: true }).catch(() => {});
  }
}

function transferModeSummary(mode: ServerToServerMode, reason?: string): string {
  return reason ? `Transfer mode: ${mode} (${reason})` : `Transfer mode: ${mode}`;
}

/** Fixed relay reasons for server→server types that never go direct. */
const S2S_RELAY_REASON_DATABASE = 'database dumps are relayed through this host';
const S2S_RELAY_REASON_VOLUME = 'Docker volume archives are relayed through this host';
const S2S_RELAY_REASON_ENCRYPTED = 'encrypted backups are relayed through this host';
const S2S_RELAY_REASON_DEDUP = 'deduplicated backups are relayed through this host';
const FULL_TAR_FALLBACK_SUFFIX =
  'streaming a full tar from the source (no temporary copy)';

export async function transferServerToServer(
  options: {
    sourceServer: ServerRow;
    destServer: ServerRow;
    sourcePath: string;
    destPath: string;
    excludePatterns: string[];
    deleteExtraneous?: boolean;
    protectFilters?: string[];
    /** Preserve hard links/ACLs/xattrs/sparse/numeric ids on both rsync endpoints. */
    preserveMetadata?: boolean;
    linkDest?: string | null;
    bandwidthLimitKbps?: number | null;
    /** The source is one file: copy it into `destPath`. */
    sourceIsFile?: boolean;
    /** Accept a few files that vanished while reading (rsync exit 24). */
    allowVanished?: boolean;
    /** Abort the transfer (run cancelled). */
    signal?: AbortSignal;
    /** Connection options (retry logging + abort signal) for the control sessions. */
    connectOptions?: ConnectToServerOptions;
  },
  deps: S2sTransferDeps = defaultS2sTransferDeps
): Promise<ServerToServerTransferResult> {
  const destHostPort = `${options.destServer.host}:${options.destServer.port}`;
  options.signal?.throwIfAborted();
  const sourceSsh = await deps.connectToServer(
    normalizeServer(options.sourceServer),
    options.connectOptions
  );
  const destSsh = await deps.connectToServer(
    normalizeServer(options.destServer),
    options.connectOptions
  );

  let ephemeralCleanup: (() => Promise<void>) | undefined;
  let marker: string | undefined;
  let credentials: { keyPath: string; knownHostsPath: string } | undefined;

  try {
    if (options.preserveMetadata) {
      await assertRemoteRsyncMetadataSupport(
        sourceSsh,
        `source server ${options.sourceServer.name?.trim() || options.sourceServer.host}`
      );
      await assertRemoteRsyncMetadataSupport(
        destSsh,
        `destination server ${options.destServer.name?.trim() || options.destServer.host}`
      );
    }
    await deps.ensureDir(destSsh, options.destPath);

    const finishRelay = async (
      relayReason: string,
      extraDetail?: string
    ): Promise<ServerToServerTransferResult> => {
      options.signal?.throwIfAborted();
      const relay = await relayServerToServer(
        {
          ...options,
          sourceSsh,
          destSsh,
        },
        deps
      );
      const lines = [
        transferModeSummary('relay', relayReason),
        extraDetail ? `Probe: ${extraDetail}` : '',
        relay.stdout,
        // Repeat at the end: the 512 KiB log cap keeps the tail only.
        transferModeSummary('relay', relayReason),
      ];
      return {
        mode: 'relay',
        reason: relayReason,
        stdout: lines.filter(Boolean).join('\n'),
        stderr: relay.stderr,
      };
    };

    // Probe first: generating/installing a key (and touching authorized_keys)
    // is pointless when the source cannot open a TCP connection to the dest.
    const probe = await deps.probeReachable(
      sourceSsh,
      options.destServer.host,
      options.destServer.port
    );

    if (!probe.ok) {
      const reason = `source cannot reach ${destHostPort} (TCP probe failed)`;
      console.warn(`Source cannot reach destination; using relay via LazyBackup host: ${reason}`);
      return await finishRelay(reason, probe.detail);
    }

    // Direct attempt. Every setup step falls back to relay: the relay path
    // needs none of this (no ssh-keygen, no SFTP, no authorized_keys write).
    let phase: 'setup' | 'handshake' | 'rsync' = 'setup';
    try {
      const ephemeral = await deps.generateKeyPair();
      ephemeralCleanup = ephemeral.cleanup;
      marker = ephemeral.marker;

      await deps.installKey(destSsh, ephemeral.marker, ephemeral.publicKey);

      credentials = await deps.uploadCredentials(sourceSsh, ephemeral.privateKeyPath);

      phase = 'handshake';
      const handshake = await deps.handshake({
        sourceSsh,
        destUsername: options.destServer.username,
        destHost: options.destServer.host,
        destPort: options.destServer.port,
        credentials,
      });
      if (!handshake.ok) {
        const reason = `source could not SSH to the destination with the ephemeral key (auth, host key or rsync on destination): ${errorSnippet(handshake.detail)}`;
        console.warn(`Ephemeral handshake failed; using relay via LazyBackup host: ${reason}`);
        return await finishRelay(reason);
      }

      phase = 'rsync';
      const result = await deps.directRsync({
        sourceSsh,
        sourcePath: options.sourcePath,
        destUsername: options.destServer.username,
        destHost: options.destServer.host,
        destPort: options.destServer.port,
        destPath: options.destPath,
        ephemeralPrivateKeyPath: ephemeral.privateKeyPath,
        excludePatterns: options.excludePatterns,
        deleteExtraneous: options.deleteExtraneous,
        protectFilters: options.protectFilters,
        preserveMetadata: options.preserveMetadata,
        linkDest: options.linkDest,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        remoteCredentials: credentials,
        sourceIsFile: options.sourceIsFile,
        allowVanished: options.allowVanished,
        signal: options.signal,
      });
      return {
        mode: 'direct',
        stdout: [
          transferModeSummary('direct'),
          result.stdout,
          transferModeSummary('direct'),
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: result.stderr,
      };
    } catch (directError) {
      // A cancelled run must not fall back to the relay and keep transferring.
      options.signal?.throwIfAborted();
      const detail =
        errorSnippet(
          directError instanceof Error ? directError.message : String(directError)
        ) ?? 'unknown error';
      let reason: string;
      if (phase === 'rsync') {
        reason = isMissingSourceRsync(detail)
          ? 'source has no rsync'
          : `direct rsync failed: ${detail}`;
      } else if (phase === 'handshake') {
        reason = `source could not SSH to the destination with the ephemeral key (auth, host key or rsync on destination): ${detail}`;
      } else {
        reason = `ephemeral key setup failed: ${detail}`;
      }
      console.warn(`Direct transfer failed; using relay via LazyBackup host: ${reason}`);
      return await finishRelay(reason);
    }
  } finally {
    if (credentials) {
      await deps.cleanupCredentials(sourceSsh, credentials).catch(() => {});
    }
    if (marker) {
      await deps.removeKey(destSsh, marker).catch(() => {});
    }
    await ephemeralCleanup?.();
    sourceSsh.dispose();
    destSsh.dispose();
  }
}

/** Map an rsync failure that means the *source* lacks the binary. */
function isMissingSourceRsync(snippetText: string): boolean {
  return /rsync: (?:command )?not found|rsync: not found|command not found|exit 127/i.test(
    snippetText
  );
}


type LandProvenance = {
  sourceSha256?: string;
  uploadSkipped?: boolean;
  artifactUploadedAt?: Date;
  artifactSize?: number;
};

function landProvenanceOf(landed: LandLocalFileArtifactResult): LandProvenance {
  return {
    sourceSha256: landed.sourceSha256,
    uploadSkipped: landed.uploadSkipped ?? false,
    artifactUploadedAt: landed.artifactUploadedAt,
    ...(landed.size !== undefined ? { artifactSize: landed.size } : {}),
  };
}

type HookSshSession = Awaited<ReturnType<typeof connectToServer>>;

const LIFECYCLE_HOOK_SECTIONS: Record<LifecycleCommandLabel, string> = {
  'post-backup': LOG_SECTION.postBackup,
  'on-failure': LOG_SECTION.onFailure,
};

const LIFECYCLE_HOOK_TITLES: Record<LifecycleCommandLabel, string> = {
  'post-backup': 'Post-backup',
  'on-failure': 'On-failure',
};

/** Hook output can be chatty; keep more than exec's 1 MiB default. */
const LIFECYCLE_COMMAND_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * Why this backup must not run pre/post/on-failure commands, or null when it
 * can. A linked copy has no source of its own (its commands are placeholders),
 * S3/Git sources have no shell host, and an instance backup must never execute
 * commands against the data it is packing.
 */
export function lifecycleHookSkipReason(config: {
  sourceKind?: 'local' | 'server' | 's3' | 'git' | null;
  sourceType?:
    | 'path'
    | 'docker_volume'
    | 'database'
    | 'lazybackup_instance'
    | 'git_repo'
    | null;
  copyOfConfigId?: string | null;
  linkedCopy?: unknown;
}): string | null {
  if (config.copyOfConfigId || config.linkedCopy) {
    return 'linked copies have no source of their own';
  }
  const sourceKind = config.sourceKind || 'server';
  const sourceType = config.sourceType || 'path';
  if (!shouldRunPreBackupCommands(sourceKind, sourceType)) {
    if (sourceKind === 's3' || sourceKind === 'git') {
      return `${sourceKind === 's3' ? 'S3' : 'Git'} sources have no shell host`;
    }
    return 'instance backups never run shell commands against the packed data';
  }
  return null;
}

export function shouldRunLifecycleCommands(config: {
  sourceKind?: 'local' | 'server' | 's3' | 'git' | null;
  sourceType?:
    | 'path'
    | 'docker_volume'
    | 'database'
    | 'lazybackup_instance'
    | 'git_repo'
    | null;
  copyOfConfigId?: string | null;
  linkedCopy?: unknown;
}): boolean {
  return lifecycleHookSkipReason(config) === null;
}

/**
 * Abort signal for one hook command: the caller's signal (a post-backup hook
 * follows the run) plus a hard per-command timeout.
 */
function lifecycleHookAbortSignal(
  timeoutMs: number,
  parent?: AbortSignal
): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${timeoutMs} ms`)),
    Math.max(1, timeoutMs)
  );
  (timer as unknown as { unref?: () => void }).unref?.();
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', () => controller.abort(parent.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Same execution host as pre-backup commands: this host's shell, or the source
 * server over SSH. Reuses an open source session when there is one (the run
 * already connected for pre-backup/transfers) and closes the one it opened.
 */
async function prepareLifecycleHookSession(options: {
  config: BackupConfigWithEndpoints;
  sourceKind: 'local' | 'server' | 's3' | 'git';
  sourceSsh: HookSshSession | null;
  signal?: AbortSignal;
  connectOptions?: ConnectToServerOptions;
}): Promise<{ execute: LifecycleCommandExecutor; dispose: () => Promise<void> }> {
  if (options.sourceKind === 'server' && options.config.server) {
    const reused = options.sourceSsh;
    const ssh =
      reused ??
      (await connectToServer(normalizeServer(options.config.server), options.connectOptions));
    return {
      execute: async (command, { timeoutMs }) => {
        const result = await ssh.execCommand(command, {
          signal: lifecycleHookAbortSignal(timeoutMs, options.signal),
        });
        return {
          stdout: result.stdout || '',
          stderr: result.stderr || '',
          code: result.code,
        };
      },
      dispose: async () => {
        if (!reused) ssh.dispose();
      },
    };
  }

  return {
    execute: async (command, { timeoutMs }) => {
      const result = await execAsync(command, {
        ...(options.signal ? { signal: options.signal } : {}),
        timeout: Math.max(1, timeoutMs),
        maxBuffer: LIFECYCLE_COMMAND_MAX_BUFFER,
      });
      return {
        stdout: String(result.stdout || ''),
        stderr: String(result.stderr || ''),
        code: 0,
      };
    },
    dispose: async () => {},
  };
}

/** Race a hook against its budget so it can never keep a run open forever. */
async function runLifecycleHookWithBudget(
  work: Promise<string>,
  budgetMs: number,
  onTimeout: () => string
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), budgetMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run a configured post-backup / on-failure hook and return the log block to
 * append. Never throws: a broken hook is data-safety-neutral and must not
 * change the run's outcome.
 */
async function runConfiguredLifecycleHook(options: {
  config: BackupConfigWithEndpoints;
  kind: 'postBackup' | 'onFailure';
  historyId: string;
  status: LifecycleCommandStatus;
  artifactPath: string;
  errorMessage?: string | null;
  sourceSsh: HookSshSession | null;
  signal?: AbortSignal;
  connectOptions?: ConnectToServerOptions;
}): Promise<string> {
  const commandsText = (
    options.kind === 'postBackup'
      ? options.config.postBackupCommands
      : options.config.onFailureCommands
  )?.trim();
  if (!commandsText) return '';

  const label: LifecycleCommandLabel =
    options.kind === 'postBackup' ? 'post-backup' : 'on-failure';
  const section = LIFECYCLE_HOOK_SECTIONS[label];
  const title = LIFECYCLE_HOOK_TITLES[label];

  const skipReason = lifecycleHookSkipReason(options.config);
  if (skipReason) {
    return buildLifecycleCommandLog(section, [
      `${title} commands skipped: ${skipReason}`,
    ]);
  }

  const budgetMs =
    label === 'post-backup'
      ? POST_BACKUP_COMMAND_TIMEOUT_MS
      : ON_FAILURE_COMMAND_TIMEOUT_MS;
  const sourceKind = options.config.sourceKind || 'server';
  const envPrefix = buildLifecycleEnvPrefix({
    backupId: options.config.id,
    backupName: options.config.name,
    historyId: options.historyId,
    status: options.status,
    artifactPath: options.artifactPath,
    errorMessage: options.errorMessage,
  });

  const work = (async () => {
    const session = await prepareLifecycleHookSession({
      config: options.config,
      sourceKind,
      sourceSsh: options.sourceSsh,
      signal: options.signal,
      connectOptions: options.connectOptions,
    });
    try {
      const run = await runLifecycleCommands({
        commandsText,
        execute: session.execute,
        envPrefix,
        label,
        budgetMs,
      });
      const failureLines = formatLifecycleFailureLines(label, run.failures);
      const body = [run.log, failureLines].filter(Boolean).join('\n\n');
      return body ? buildLifecycleCommandLog(section, [body]) : '';
    } finally {
      await session.dispose().catch(() => {});
    }
  })().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const snippet = errorSnippet(message) || message;
    return buildLifecycleCommandLog(section, [
      `${title} commands could not run: ${snippet}`,
    ]);
  });

  return runLifecycleHookWithBudget(work, budgetMs, () =>
    buildLifecycleCommandLog(section, [
      `${title} commands stopped after ${formatLifecycleCommandBudget(
        budgetMs
      )}: time limit reached; their output was not recorded`,
    ])
  );
}

/**
 * Execute a backup based on its configuration
 */
/**
 * Disk-preflight seams. Tests replace members on their own (cache-busted)
 * module instance instead of mocking `fs`/`@/lib/db`.
 */
export const diskPreflightDeps: {
  statfn?: DiskStatfsFn;
  devfn?: DiskDeviceFn;
  tmpDir?: string;
  /** Overrides the config's last successful run sizes (executeBackup only). */
  lastRunSizes?: (configId: string) => Promise<LastRunSizes | null>;
} = {};

function diskPreflightOptions() {
  return {
    mode: parseDiskPreflightMode(process.env[DISK_PREFLIGHT_ENV]),
    ...(diskPreflightDeps.statfn ? { statfn: diskPreflightDeps.statfn } : {}),
    ...(diskPreflightDeps.devfn ? { devfn: diskPreflightDeps.devfn } : {}),
    ...(diskPreflightDeps.tmpDir ? { tmpDir: diskPreflightDeps.tmpDir } : {}),
  };
}

/** Container-detection seam for executeBackup tests. */
export const containerPathDeps: {
  detectContainer?: () => Promise<boolean>;
} = {};

export async function executeBackup(config: BackupConfigWithEndpoints, historyId: string): Promise<void> {
  let sourceSsh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let destSsh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let cleanupDestIdentity: (() => Promise<void>) | undefined;
  let preBackupLog = '';
  /** Pre-backup commands started, so a cancelled run has something to undo (see the catch block). */
  let preBackupStarted = false;
  /** Containers stopped for this run; released as soon as the source was read. */
  let containerStopSession: Awaited<ReturnType<typeof beginContainerStopsForRun>> = null;
  const containerLogs: string[] = [];
  let containerStartFailure: ContainerStartFailure | null = null;
  /** Database probe run before the destination is prepared (reused by the dump branch). */
  let databaseProbe: Awaited<ReturnType<typeof probeDatabaseDump>> | null = null;
  /** Current artifact path (function scope so a failed run can pass LB_ARTIFACT). */
  let artifactPath = '';
  let localDbTmpDir: string | null = null;
  let localDockerTmpDir: string | null = null;
  const encryptTmpPaths: string[] = [];
  /** Remove the allocated version folder when the transfer never landed. */
  let failedVersionCleanup: (() => Promise<void>) | null = null;
  let landed = false;
  /** Server→server only: how bytes moved, and why the relay was chosen. */
  let transferMode: ServerToServerMode | null = null;
  let transferModeReason: string | null = null;
  /** One log line when this run is bandwidth-limited (empty otherwise). */
  let bandwidthLog = '';
  /** One `Low disk space:` block when this host is tight on space (abort cases throw instead). */
  let diskSpaceLog = '';
  /** Linked copy run: names the parent run at the top of the log. */
  const linkedCopyLogHeader = config.linkedCopy
    ? buildLinkedCopyLogHeader(config.linkedCopy)
    : '';
  // Register for cancellation/time limits (reused when an enclosing linked
  // copy runner already registered this history id). The signal is threaded
  // into the child processes below; `finally` removes the registration.
  const runControl: RunControlHandle = acquireRunControl(historyId, {
    timeoutMinutes: config.runTimeoutMinutes ?? null,
  });
  const signal = runControl.signal;
  beginLiveRun('backup', historyId, config.id);
  const liveLog = (text: string) => {
    if (text) {
      appendLiveLog(
        'backup',
        historyId,
        text.endsWith('\n') ? text : `${text}\n`,
        config.id
      );
    }
  };
  const livePhase = (phase: string) => setLivePhase('backup', historyId, phase, config.id);
  const containerLog = (line: string) => {
    if (!line) return;
    containerLogs.push(line);
    liveLog(line);
  };
  const persistStoppedContainers = async (
    state: PersistedStoppedContainers | null
  ): Promise<void> => {
    await db
      .update(backupHistory)
      .set({
        stoppedContainers: state ? JSON.stringify(state) : null,
      })
      .where(eq(backupHistory.id, historyId));
  };
  const sendContainersNotStartedAlert = (failure: ContainerStartFailure) => {
    void import('@/lib/notify/failure-webhook')
      .then(({ notifyContainersNotStarted }) =>
        notifyContainersNotStarted({
          historyId,
          host: failure.hostLabel,
          containers: failure.containers,
          errorMessage: `Containers not started on ${failure.hostLabel}: ${failure.containers.join(', ')} (${failure.error})`,
          configId: config.id,
          backupName: config.name,
        })
      )
      .catch((error) => console.error('Containers-not-started alert error:', error));
  };
  /** Lines emitted when a transient SSH connection failure was retried. */
  const sshConnectLog: string[] = [];
  const onSshConnectRetry = (message: string) => {
    sshConnectLog.push(message);
  };
  const sshConnectOptions: ConnectToServerOptions = {
    signal,
    onRetry: onSshConnectRetry,
  };

  try {
    console.log(`Starting backup: ${config.name} (${historyId})`);
    livePhase('starting');
    liveLog(`Starting backup: ${config.name}`);

    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      throw new Error('Not in Node.js environment');
    }

    const sourceKind = config.sourceKind || 'server';
    const destinationKind: 'local' | 'server' | 's3' | 'peer' =
      config.destinationKind || 'local';
    const sourceType = config.sourceType || 'path';
    const includePathsSupported =
      sourceType === 'path' && (sourceKind === 'local' || sourceKind === 'server');
    let includePaths: string[] = [];
    if (hasIncludePathLines(config.includePaths)) {
      if (!includePathsSupported) {
        throw new Error(
          'Selecting only some folders (includePaths) is only supported for folder backups from this host or a server'
        );
      }
      includePaths = parseIncludePaths(config.includePaths, config.sourcePath);
    }
    const userExcludePatterns = config.excludePatterns
      ? config.excludePatterns.split('\n').filter(Boolean)
      : [];
    const excludePatterns = composeSourceFilters(includePaths, userExcludePatterns);
    const timestamp = formatVersionTimestamp(new Date(), await getAppTimezone());
    // Optional per-backup cap (KiB/s). Restores never pass it, so they stay
    // unlimited; backups apply it to every network leg below.
    const bandwidthLimitKbps = config.bandwidthLimitKbps ?? null;
    if (bandwidthLimitKbps != null) {
      bandwidthLog = `Bandwidth limit: ${formatBandwidthLimit(bandwidthLimitKbps)}`;
    }

    const useDedup = Boolean(config.enableDedup);
    if (useDedup && sourceType === 'lazybackup_instance') {
      throw new Error(
        'Deduplicated storage is not supported for LazyBackup instance backups'
      );
    }

    if (sourceKind === 'server' && !config.server) {
      throw new Error('Source server is missing from backup configuration');
    }
    if (destinationKind === 'server' && !config.destinationServer) {
      throw new Error('Destination server is missing from backup configuration');
    }
    if (sourceKind === 's3' && !config.sourceS3Profile) {
      throw new Error('Source S3 profile is missing from backup configuration');
    }
    if (destinationKind === 's3' && !config.destinationS3Profile) {
      throw new Error('Destination S3 profile is missing from backup configuration');
    }
    if (destinationKind === 'peer' && !config.destinationPeer) {
      throw new Error('Destination bro peer is missing from backup configuration');
    }
    if (destinationKind === 'peer' && config.destinationPeer) {
      if (config.destinationPeer.status !== 'active') {
        throw new Error(
          `Destination bro peer "${config.destinationPeer.name}" is ${config.destinationPeer.status}; re-pair before backing up to it`
        );
      }
    }
    if (sourceType === 'docker_volume' && sourceKind !== 'server' && sourceKind !== 'local') {
      throw new Error('Docker volume backups require this host or a source server');
    }
    if (sourceKind === 's3' && sourceType !== 'path') {
      throw new Error('S3 sources only support path (object prefix) backups');
    }

    if (sourceType === 'lazybackup_instance' && sourceKind !== 'local') {
      throw new Error('LazyBackup instance backups require a local source');
    }
    if (
      sourceType === 'lazybackup_instance' &&
      destinationKind === 'peer' &&
      !config.instanceBackupPassphrase?.trim()
    ) {
      throw new Error(
        'LazyBackup instance backups to Bro destinations require an archive passphrase'
      );
    }
    if (sourceType === 'git_repo' && sourceKind !== 'git') {
      throw new Error('Git repository backups require a Git source');
    }
    if (sourceKind === 'git' && sourceType !== 'git_repo') {
      throw new Error('Git sources only support Git repository (bare mirror) backups');
    }
    if (sourceKind === 'git' && !config.sourceGitRepo) {
      throw new Error('Git repository is missing from backup configuration');
    }

    await assertTransferServersHaveKeys({
      sourceType,
      sourceKind,
      destinationKind,
      server: config.server,
      destinationServer: config.destinationServer,
    });

    // Fail before pre-backup commands, guards and destination work when the
    // SSH account has no real shell. The capability probe is cached on this
    // session, so a healthy rsync server later reuses the same answer.
    if (sourceKind === 'server' && config.server) {
      sourceSsh ??= await connectToServer(normalizeServer(config.server), sshConnectOptions);
      const { restrictedShell } = await getBackupTransportCapabilities(sourceSsh);
      assertNotRestrictedShell(restrictedShell);
    }

    const isPeerDestination = destinationKind === 'peer';
    // Instance archives are protected by their passphrase wrap; never age-vault encrypted.
    const enableEncryption =
      sourceType === 'lazybackup_instance'
        ? false
        : Boolean(config.enableEncryption) || isPeerDestination;
    const useEncryptedLand = enableEncryption;

    // Disk preflight, before any pre-backup command or destination work: abort
    // when a whole archive must land on a filesystem of this host that cannot
    // hold it (1× the last archive); otherwise warn on the 2× rule.
    // `DISK_PREFLIGHT=warn` keeps it warning-only.
    const diskPreflight = await runDiskSpacePreflight(
      {
        id: config.id,
        destinationKind,
        destinationPath: config.destinationPath,
      },
      {
        ...diskPreflightOptions(),
        ...(diskPreflightDeps.lastRunSizes
          ? { lastRun: await diskPreflightDeps.lastRunSizes(config.id) }
          : {}),
        shape: {
          sourceType,
          sourceKind,
          destinationKind,
          dedup: useDedup,
          encrypted: enableEncryption,
          dbEngine: config.dbEngine,
          linkedCopy: Boolean(config.copyOfConfigId),
          dedupArchiveStaging: parseDedupArchiveStaging(process.env[DEDUP_ARCHIVE_STAGING_ENV]),
        },
        sqliteSourcePath:
          sourceType === 'database' && sourceKind === 'local' && config.dbEngine === 'sqlite'
            ? config.sourcePath
            : null,
      }
    ).catch((): DiskSpacePreflightResult => ({ warning: '', abort: null }));
    if (diskPreflight.abort) throw new Error(diskPreflight.abort);
    diskSpaceLog = diskPreflight.warning;
    // Bro/S3: skip the upload when the archive is unchanged since the last delivery.
    const unchangedSkipEnabled =
      !useDedup &&
      unchangedSkipEligible({
        enableVersioning: config.enableVersioning,
        enableFileRetention: config.enableFileRetention,
        destinationKind,
        sourceType,
      });
    const unchangedSkipFor = (encrypted: boolean, sourceSha256?: string) =>
      unchangedSkipEnabled
        ? {
            configId: config.id,
            historyId,
            encrypted,
            sourceSha256,
            versioned: Boolean(config.enableVersioning),
          }
        : null;
    const deleteExtraneous =
      sourceType === 'path' &&
      !useDedup &&
      !useEncryptedLand &&
      sourceKind !== 's3' &&
      destinationKind !== 's3' &&
      destinationKind !== 'peer' &&
      Boolean(config.deleteExtraneous);
    const preserveMetadata = Boolean(config.preserveMetadata);
    if (preserveMetadata) {
      // Fail closed if an invalid combination somehow reached a run.
      const issue = preserveMetadataCombinationIssue({
        sourceType,
        sourceKind,
        destinationKind,
        enableDedup: useDedup,
        enableEncryption,
      });
      if (issue) throw new Error(issue);
    }

    // Pre-backup commands (not applicable for S3, Git, or instance sources)
    if (
      config.preBackupCommands &&
      config.preBackupCommands.trim() &&
      shouldRunPreBackupCommands(sourceKind, sourceType)
    ) {
      signal.throwIfAborted();
      let executePreBackupCommand: (command: string) => Promise<PreBackupCommandResult>;

      if (sourceKind === 'server' && config.server) {
        sourceSsh ??= await connectToServer(normalizeServer(config.server), sshConnectOptions);
        console.log(`Running pre-backup commands for ${config.name}`);
        const ssh = sourceSsh;
        executePreBackupCommand = async (command) => {
          const result = await ssh.execCommand(command, { signal });
          return { stdout: result.stdout || '', stderr: result.stderr || '', code: result.code };
        };
      } else {
        executePreBackupCommand = async (command) => {
          const result = await execAsync(command, signal ? { signal } : undefined);
          return {
            stdout: String(result.stdout || ''),
            stderr: String(result.stderr || ''),
            code: 0,
          };
        };
      }

      preBackupStarted = true;
      const preBackup = await runPreBackupCommands(
        config.preBackupCommands,
        executePreBackupCommand,
        sourceKind === 'server' && config.server ? undefined : { label: 'local' }
      );
      preBackupLog = preBackup.log;
      if (preBackup.failures.length > 0) {
        throw new Error(formatPreBackupFailureError(preBackup.failures));
      }
    }

    // Stop configured containers (and the running users of a Docker volume)
    // after pre-backup commands, before anything reads the source.
    containerStopSession = await beginContainerStopsForRun({
      config,
      historyId,
      sourceSsh,
      connectSourceSsh: async () => {
        sourceSsh ??= await connectSourceForStop(config, {
          signal,
          onRetry: onSshConnectRetry,
        });
        return sourceSsh;
      },
      persist: persistStoppedContainers,
      onLog: containerLog,
    });
    signal.throwIfAborted();

    // In a container, "this host" is the LazyBackup container. A missing
    // local source usually means a host folder that was never mounted.
    if (sourceKind === 'local' && sourceType === 'path') {
      const localSource = expandLocalPath(config.sourcePath);
      const accessible = await fs.access(localSource).then(
        () => true,
        () => false
      );
      if (!accessible) {
        const inContainer = await (
          containerPathDeps.detectContainer ?? detectRunningInContainer
        )().catch(() => false);
        if (inContainer) {
          throw new Error(localSourceNotAccessibleMessage(localSource, true));
        }
      }
    }

    // Plain copies of one file land in the destination folder under its name.
    // Archives handle a single file themselves, except when it is pulled first.
    let sourceIsFile = false;
    if (sourceType === 'path' && sourceKind !== 's3' && !useDedup) {
      if (sourceKind === 'server' && config.server && !sourceSsh) {
        sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
      }
      sourceIsFile = await detectSingleFileSource(sourceKind, config.sourcePath, sourceSsh);
      if (sourceIsFile && !useEncryptedLand) await recordSingleFileSource(historyId);
    }
    // Before the empty-source guard: backups stored inside the source are not
    // source files, and an emptied source must not look like it still has some.
    const overlap = await findPathOverlap(config, {
      sourceIsFile,
      deleteExtraneous,
      exec: async (command) => {
        // Only called when both ends are the same server.
        sourceSsh ??= await connectToServer(normalizeServer(config.server!), sshConnectOptions);
        return sourceSsh.execCommand(command, { signal });
      },
    });
    if (overlap.problem) throw new Error(overlap.problem);
    let overlapLog = '';
    if (overlap.exclude) {
      addOverlapExclude(excludePatterns, overlap.exclude);
      overlapLog = overlapExcludeLog(config.destinationPath, overlap.exclude);
      liveLog(overlapLog);
    }

    // After the pre-backup commands (they may mount the source), before anything
    // touches the destination: every selected include path must exist. Missing
    // paths fail (or only warn with allowEmptySource); an inconclusive probe
    // warns and lets the transfer decide.
    if (includePaths.length > 0) {
      const includeResult = await checkIncludePaths({
        sourceKind,
        sourcePath: config.sourcePath,
        includePaths,
        remoteExec:
          sourceKind === 'server'
            ? async (command, stdin) => {
                sourceSsh ??= await connectToServer(
                  normalizeServer(config.server!),
                  sshConnectOptions
                );
                return sourceSsh.execCommand(command, { signal, stdin });
              }
            : undefined,
      });
      signal.throwIfAborted();
      const verdict = evaluateIncludePathsProbe(includeResult, {
        allowEmptySource: Boolean(config.allowEmptySource),
      });
      if (verdict.error) throw new Error(verdict.error);
      if (verdict.warning) {
        const line = `WARNING: ${verdict.warning}`;
        liveLog(line);
        diskSpaceLog = [diskSpaceLog, line].filter(Boolean).join('\n');
      }
    }

    // After the pre-backup commands (they may mount the source), before anything
    // touches the destination: an unexpectedly empty source fails the run.
    // Plain tree copies skip rsync --safe-links symlinks; archives and Docker
    // volumes keep every link; S3 tree uploads keep none.
    const sourceSymlinkPolicy: SourceSymlinkPolicy =
      sourceType === 'docker_volume' || useDedup || useEncryptedLand
        ? 'all'
        : destinationKind === 's3'
          ? 'none'
          : 'rsync-safe';
    const sourceLog = await guardEmptySource({
      configId: config.id,
      historyId,
      sourceType,
      sourceKind,
      sourcePath: config.sourcePath,
      allowEmptySource: Boolean(config.allowEmptySource),
      symlinkPolicy: sourceSymlinkPolicy,
      // A plain S3 → local copy downloads the whole prefix (no excludes).
      excludePatterns:
        sourceKind === 's3' && destinationKind === 'local' && !useDedup && !useEncryptedLand
          ? []
          : excludePatterns,
      s3SourceProfile: config.sourceS3Profile ? toS3ProfileConfig(config.sourceS3Profile) : null,
      parentHistoryId: config.linkedCopy?.parentHistoryId ?? null,
      remoteExec: async (command) => {
        sourceSsh ??= await connectToServer(normalizeServer(config.server!), sshConnectOptions);
        return sourceSsh.execCommand(command, { signal });
      },
      signal,
    });
    if (sourceLog) {
      liveLog(sourceLog);
      diskSpaceLog = [diskSpaceLog, sourceLog].filter(Boolean).join('\n');
    }

    // Databases: count objects before the destination is prepared, so an
    // unexpectedly empty database fails without touching it. SQLite counts
    // are only known inside its dump script and are checked before landing.
    if (sourceType === 'database') {
      if (sourceKind === 'server') {
        sourceSsh ??= await connectToServer(normalizeServer(config.server!), sshConnectOptions);
      }
      databaseProbe = await probeDatabaseDump({
        conn: connectionFromConfig(config),
        ssh: sourceKind === 'server' ? sourceSsh : null,
        signal,
      });
      if (databaseProbe.counts) {
        const guardLog = await guardEmptyDatabase({
          configId: config.id,
          historyId,
          databaseName: config.sourcePath,
          counts: databaseProbe.counts,
          allowEmptySource: Boolean(config.allowEmptySource),
          currentSnapshot: buildRestoreSnapshot(config),
        });
        if (guardLog && !databaseProbe.warnings.some((line) => line.includes('has no tables'))) {
          liveLog(guardLog);
          diskSpaceLog = [diskSpaceLog, guardLog].filter(Boolean).join('\n');
        }
      }
    }

    signal.throwIfAborted();
    livePhase('preparing destination');
    liveLog('Preparing destination…');
    // Resolve destination path (with optional versioning subdir). The prep
    // helper also allocates the version folder and knows how to remove it when
    // this run never lands (a failed run must not consume a retention slot).
    let s3SourceProfile: S3ProfileConfig | null = null;
    if (config.sourceS3Profile) {
      s3SourceProfile = toS3ProfileConfig(config.sourceS3Profile);
    }

    const preparedDestination = await prepareBackupDestination(config, timestamp, {
      connectOptions: sshConnectOptions,
      historyId,
    });
    const localDestination = preparedDestination.localDestination;
    const remoteDestination = preparedDestination.remoteDestination;
    const s3DestinationPrefix = preparedDestination.s3DestinationPrefix;
    const s3DestProfile = preparedDestination.s3DestProfile;
    const peerPrefix = preparedDestination.peerPrefix;
    destSsh = preparedDestination.destSsh;
    failedVersionCleanup = preparedDestination.failedVersionCleanup;

    // A linked copy reads a finished backup: nothing may vanish there.
    const copyMode = { sourceIsFile, allowVanished: !config.linkedCopy };

    // Versioned plain path trees: hard-link files unchanged since the previous
    // version (rsync --link-dest) so each version only costs what changed.
    // Encrypted path backups land as one archive and keep full copies.
    let linkDest: string | null = null;
    if (
      config.enableVersioning &&
      !useDedup &&
      sourceType === 'path' &&
      !useEncryptedLand &&
      sourceKind !== 'git'
    ) {
      if (destinationKind === 'local' && localDestination) {
        linkDest = await findLocalLinkDest(
          localDestination,
          await incompleteVersionNames(config, historyId)
        );
      } else if (destinationKind === 'server' && remoteDestination && destSsh) {
        linkDest = await findRemoteLinkDest(
          destSsh,
          remoteDestination,
          await incompleteVersionNames(config, historyId)
        );
      }
    }

    // `--delete` must not remove older backups (version folders, dedup store,
    // archives) that live in the same destination folder.
    let mirrorProtection: { filters: string[]; log: string } = { filters: [], log: '' };
    if (deleteExtraneous && !config.enableVersioning) {
      const destSession = destSsh;
      const sourceServer = sourceKind === 'server' ? config.server : null;
      mirrorProtection = await resolveMirrorProtection({
        config,
        historyId,
        destination: destSession
          ? { path: remoteDestination!, connect: async () => destSession }
          : { path: localDestination! },
        source: {
          path: config.sourcePath,
          connect: sourceServer
            ? async () =>
                (sourceSsh ??= await connectToServer(
                  normalizeServer(sourceServer),
                  sshConnectOptions
                ))
            : undefined,
        },
      });
    }

    let backupResult: { stdout: string; stderr: string } = { stdout: '', stderr: '' };
    let usedMethod: string = 'rsync';
    let mailboxPending = false;
    let artifactSha256: string | undefined;
    let landProvenance: LandProvenance = {};
    /** Plain S3 legs count their own files; rsync statistics do not exist there. */
    let s3TreeStats: { fileCount: number; totalSize: number } | null = null;
    // A linked copy of an S3 tree takes the files of the parent run only.
    const s3SourceTree = config.linkedCopy
      ? { manifestSha256: config.linkedCopy.parentArtifactSha256 }
      : undefined;
    /** Set when this run landed deduplicated chunks: logical vs newly stored bytes. */
    let dedupRunStats: { packedSize: number; newStoredBytes: number } | null = null;
    artifactPath =
      destinationKind === 'local'
        ? localDestination!
        : destinationKind === 'server'
          ? remoteDestination!
          : destinationKind === 'peer'
            ? `peer://${config.destinationPeer!.id}/${peerPrefix || ''}`
            : formatS3ArtifactPath(s3DestProfile!.bucket, s3DestinationPrefix || '');
    livePhase('transferring');
    liveLog('Running backup transfer…');

    // --- LazyBackup instance meta-backup ---
    if (sourceType === 'lazybackup_instance') {
      if (
        instanceBackupNeedsPassphrase({
          instanceBackupPassphrase: config.instanceBackupPassphrase,
          destinationKind,
          localDestination,
        })
      ) {
        throw new Error(INSTANCE_PASSPHRASE_REQUIRED_MESSAGE);
      }
      const packed = await packLazybackupInstance({
        passphrase: config.instanceBackupPassphrase,
        archiveBaseName: `lazybackup-instance-${timestamp}`,
        signal,
      });
      encryptTmpPaths.push(packed.tmpDir);
      const selfTestLine = packed.inspection.selfTest
        ? formatArchiveSelfTest(packed.inspection.selfTest)
        : '';

      signal.throwIfAborted();
      const landed = await landLocalFileArtifact({
        localFilePath: packed.localPath,
        archiveName: packed.archiveName,
        destinationKind: destinationKind as 'local' | 'server' | 's3' | 'peer',
        localDestination,
        remoteDestination,
        destinationServer: config.destinationServer,
        destSsh,
        s3DestProfile,
        s3DestinationPrefix,
        destinationPeer: config.destinationPeer,
        peerPrefix: peerPrefix || '',
        clearStalePeerDeletes: true,
        bandwidthLimitKbps,
        knownSha256: packed.artifactSha256,
        signal,
      });
      if (landed.cleanupDestIdentity) {
        cleanupDestIdentity = landed.cleanupDestIdentity;
      }
      destSsh = landed.destSsh;
      usedMethod = packed.passphraseWrapped
        ? `lazybackup-instance-passphrase-${landed.usedMethod}`
        : `lazybackup-instance-${landed.usedMethod}`;
      artifactPath = landed.artifactPath;
      mailboxPending = Boolean(landed.mailboxPending);
      artifactSha256 = landed.artifactSha256;
      landProvenance = landProvenanceOf(landed);
      backupResult = {
        stdout: [
          'Source: LazyBackup instance (SQLite + age vault + SSH keys)',
          packed.passphraseWrapped ? 'Wrap: age passphrase' : 'Wrap: none (trusted destination)',
          packed.snapshotFallback
            ? 'Snapshot: VACUUM INTO by the app itself (no Bun binary)'
            : null,
          selfTestLine || null,
          landed.stdout,
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: '',
      };
    } else if (sourceType === 'git_repo') {
      const repo = config.sourceGitRepo!;
      const keyContent = repo.sshKeyId
        ? await resolvePrivateKeyForSshKeyId(repo.sshKeyId)
        : null;
      const gitArchiveBase = slugifyArchiveBase(repo.name || config.name || 'git-mirror');

      let landed: LandLocalFileArtifactResult;
      let encrypted = false;
      let refCount: number;
      let mirrorLog: string | undefined;
      let selfTestLine = '';
      const extraGitLines: string[] = [];
      if (useDedup) {
        // Deduplicated: list + stream the updated mirror as tar members while
        // holding the mirror lock (no staged archive; unchanged files reused).
        signal.throwIfAborted();
        const gitDedup = await landGitMirrorDedup({
          url: repo.url,
          keyContent,
          archiveBaseName: gitArchiveBase,
          configId: config.id,
          destinationKey: incrementalDestinationKey(config),
          signal,
          land: (input) =>
            landDedupArtifact({
              ...(input.kind === 'members'
                ? { members: input.members }
                : { localFilePath: input.localFilePath }),
              archiveName: input.archiveName,
              destinationKind,
              localDestination,
              remoteDestination,
              destinationServer: config.destinationServer,
              destSsh,
              s3DestProfile,
              s3DestinationPrefix,
              configId: config.id,
              destinationPath: config.destinationPath,
              destinationPeer: config.destinationPeer,
              peerPrefix: peerPrefix || '',
              historyId,
              encrypt: useEncryptedLand,
              bandwidthLimitKbps,
              signal,
            }),
        });
        const dedup = gitDedup.landed;
        landed = dedup;
        encrypted = useEncryptedLand;
        refCount = gitDedup.refCount;
        mirrorLog = gitDedup.mirrorLog;
        if (gitDedup.incremental) {
          extraGitLines.push('Archive built from mirror listing (tar-member-fastcdc-v1)');
        } else if (gitDedup.inspection?.selfTest) {
          selfTestLine = formatArchiveSelfTest(gitDedup.inspection.selfTest);
        }
        extraGitLines.push(...gitDedup.logLines);
        dedupRunStats = {
          packedSize: dedup.packedSize,
          newStoredBytes: dedup.stats.newStoredBytes,
        };
      } else {
        const packed = await packGitMirror({
          url: repo.url,
          keyContent,
          archiveBaseName: gitArchiveBase,
          signal,
        });
        encryptTmpPaths.push(packed.tmpDir);
        refCount = packed.refCount;
        mirrorLog = packed.mirrorLog;
        const gitSelfTest = packed.inspection.selfTest;
        selfTestLine = gitSelfTest ? formatArchiveSelfTest(gitSelfTest) : '';
        let landPath = packed.localPath;
        let landName = packed.archiveName;
        let landSourceSha256: string | undefined;
        let landKnownSha256: string | undefined = packed.inspection.sha256;
        if (useEncryptedLand) {
          const materialized = await materializeLocalArtifact({
            hashSource: unchangedSkipEnabled,
            enableEncryption: true,
            archiveName: packed.archiveName,
            localPath: packed.localPath,
            historyId,
            knownSourceSha256: packed.inspection.sha256,
            signal,
          });
          encryptTmpPaths.push(...materialized.tmpPaths);
          landPath = materialized.localPath;
          landName = materialized.archiveName;
          encrypted = materialized.encrypted;
          landSourceSha256 = materialized.sourceSha256;
          landKnownSha256 = materialized.artifactSha256;
        }

        signal.throwIfAborted();
        landed = await landLocalFileArtifact({
          localFilePath: landPath,
          archiveName: landName,
          destinationKind: destinationKind as 'local' | 'server' | 's3' | 'peer',
          localDestination,
          remoteDestination,
          destinationServer: config.destinationServer,
          destSsh,
          s3DestProfile,
          s3DestinationPrefix,
          destinationPeer: config.destinationPeer,
          peerPrefix: peerPrefix || '',
          clearStalePeerDeletes: true,
          bandwidthLimitKbps,
          unchangedSkip: unchangedSkipFor(encrypted, landSourceSha256),
          knownSha256: landKnownSha256,
          signal,
        });
      }
      if (landed.cleanupDestIdentity) {
        cleanupDestIdentity = landed.cleanupDestIdentity;
      }
      destSsh = landed.destSsh;
      usedMethod = encrypted
        ? `git-mirror-${landed.usedMethod}-age`
        : `git-mirror-${landed.usedMethod}`;
      artifactPath = landed.artifactPath;
      mailboxPending = Boolean(landed.mailboxPending);
      artifactSha256 = landed.artifactSha256;
      landProvenance = landProvenanceOf(landed);
      backupResult = {
        stdout: [
          `Git: ${repo.url}`,
          `Refs: ${refCount}`,
          mirrorLog || null,
          encrypted ? 'Encryption: age' : '',
          selfTestLine || null,
          ...extraGitLines,
          landed.stdout,
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: '',
      };
    } else if (sourceType === 'database') {
      const dbConn = connectionFromConfig(config);
      const archiveName = archiveFileNameForDatabase(dbConn.database, dbConn.engine);
      console.log(`Dumping database: ${dbConn.engine}/${dbConn.database}`);
      // SQLite object counts are printed by the dump script/snapshot itself;
      // check them before the archive is accepted (manifest or rename).
      const checkSqliteObjectCounts = async (stderr: string): Promise<string> => {
        if (dbConn.engine !== 'sqlite') return '';
        const counts = parseObjectCounts(stderr);
        if (!counts) return '';
        return guardEmptyDatabase({
          configId: config.id,
          historyId,
          databaseName: config.sourcePath,
          counts,
          allowEmptySource: Boolean(config.allowEmptySource),
          currentSnapshot: buildRestoreSnapshot(config),
        });
      };

      // Deduplicated runs stream the dump straight into the chunk store unless
      // the temp dir clearly has room to stage it (faster dump, shorter source
      // transaction). Never a full archive in os.tmpdir() in stream mode.
      const dedupMode = useDedup ? await decideDedupArchiveMode(config.id, 'dump') : null;
      if (dedupMode) liveLog(dedupMode.logLine);
      const streamDedup = dedupMode?.mode === 'stream';

      // A local, unencrypted destination receives the dump directly (partial
      // file inside the destination, renamed on success). The old path staged
      // in os.tmpdir() and copied, needing twice the space and filling the
      // host's /tmp. Other destinations keep the staging file.
      const directLanding =
        destinationKind === 'local' &&
        localDestination &&
        !useEncryptedLand &&
        !useDedup
          ? await prepareDirectLocalArtifact({ localDestination, archiveName })
          : null;

      let packInspection!: ArtifactInspection;
      let packBytes = 0;
      let packStderr = '';
      let packLog: string;
      let landed: Awaited<ReturnType<typeof landLocalFileArtifact>>;
      let landedEncrypted = false;
      let selfTestLine = '';
      let dumpOptions: DumpOptions = {};
      let dumpWarnings: string[] = [];
      let objectCountsLine = '';

      try {
        let remoteTarget: SshCommandTarget | null = null;
        let hostLabel = '';
        if (sourceKind !== 'local') {
          if (!config.server) {
            throw new Error('Source server required for remote database backup');
          }
          if (!sourceSsh) {
            sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
          }
          const privateKey = await resolvePrivateKeyForServer(normalizeServer(config.server));
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          hostLabel =
            config.server.name?.trim() || config.server.host?.trim() || 'the source server';
          remoteTarget = {
            username: config.server.username,
            host: config.server.host,
            port: config.server.port,
            identityKeyPath: keyPath,
          };
          console.log(
            `Streaming database dump from ${hostLabel} over SSH (no temp archive on the source)`
          );
        }

        // Decide the dump flags and find out what the dump will leave out
        // (events, hidden triggers/routines…): one WARNING each, never a failure.
        const probe =
          databaseProbe ??
          (await probeDatabaseDump({
            conn: dbConn,
            ssh: remoteTarget ? sourceSsh : null,
            signal,
          }));
        dumpOptions = probe.dumpOptions;
        dumpWarnings = [...probe.warnings];
        for (const warning of probe.warnings) liveLog(warning);

        const dedupLandOptions = {
          archiveName,
          destinationKind,
          localDestination,
          remoteDestination,
          destinationServer: config.destinationServer,
          destSsh,
          s3DestProfile,
          s3DestinationPrefix,
          configId: config.id,
          destinationPath: config.destinationPath,
          destinationPeer: config.destinationPeer,
          peerPrefix: peerPrefix || '',
          historyId,
          encrypt: useEncryptedLand,
          bandwidthLimitKbps,
          signal,
        };

        if (streamDedup) {
          signal.throwIfAborted();
          const sourceSession = sourceSsh;
          const streamed = await landStreamedDedupArchive({
            produce: async (sink, produceSignal) => {
              const produced = remoteTarget
                ? await streamDatabaseDumpRemote({
                    ssh: sourceSession!,
                    conn: dbConn,
                    sink,
                    target: remoteTarget,
                    archiveName,
                    ...dumpOptions,
                    bandwidthLimitKbps,
                    signal: produceSignal,
                  })
                : await streamDatabaseDumpLocal(dbConn, {
                    sink,
                    archiveName,
                    ...dumpOptions,
                    signal: produceSignal,
                  });
              const guardLog = await checkSqliteObjectCounts(produced.stderr);
              if (guardLog && !produced.stderr.includes('has no tables')) {
                dumpWarnings.push(guardLog);
                liveLog(guardLog);
              }
              return produced;
            },
            land: (stream) => landDedupArtifact({ ...dedupLandOptions, stream }),
          });
          packInspection = streamed.produced.inspection;
          packBytes = streamed.produced.bytes;
          packStderr = streamed.produced.stderr;
          packLog = remoteTarget
            ? `Streamed database dump from ${hostLabel} over SSH into deduplicated storage (no temp archive on the source or this host)`
            : `Streamed database dump on this host (${dbConn.engine}) into deduplicated storage (no temp archive)`;
          selfTestLine = packInspection.selfTest
            ? formatArchiveSelfTest(packInspection.selfTest)
            : '';
          landed = streamed.landed;
          landedEncrypted = useEncryptedLand;
          dedupRunStats = {
            packedSize: streamed.landed.packedSize,
            newStoredBytes: streamed.landed.stats.newStoredBytes,
          };
        } else {
          let packedLocalPath: string;
          if (!remoteTarget) {
            const packed = await packDatabaseDumpLocal(dbConn, {
              outputPath: directLanding?.outputPath,
              archiveName,
              ...dumpOptions,
              signal,
            });
            localDbTmpDir = packed.tmpDir;
            packedLocalPath = packed.archivePath;
            packInspection = packed.inspection;
            packBytes = (await fs.stat(packed.archivePath)).size;
            packStderr = packed.stderr;
            packLog = `Packed database dump on this host (${dbConn.engine})`;
          } else {
            const dumpTmpDir = directLanding
              ? null
              : await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-db-'));
            localDbTmpDir = dumpTmpDir;
            const packed = await packDatabaseDumpRemote({
              ssh: sourceSsh!,
              conn: dbConn,
              outputPath: directLanding?.outputPath ?? path.join(dumpTmpDir!, archiveName),
              archiveName,
              ...dumpOptions,
              target: remoteTarget,
              bandwidthLimitKbps,
              signal,
            });
            packedLocalPath = packed.archivePath;
            packInspection = packed.inspection;
            packBytes = packed.bytes;
            packStderr = packed.stderr;
            packLog = `Streaming database dump from ${hostLabel} over SSH (no temp archive on the source)`;
          }

          // A direct local landing is still a `.partial` file here: the producer
          // already self-tested it before the rename below, so a broken dump
          // never appears under the final name.
          const dbSelfTest = packInspection.selfTest;
          selfTestLine = dbSelfTest ? formatArchiveSelfTest(dbSelfTest) : '';
          signal.throwIfAborted();
          const dbGuardLog = await checkSqliteObjectCounts(packStderr);
          if (dbGuardLog && !packStderr.includes('has no tables')) {
            dumpWarnings.push(dbGuardLog);
            liveLog(dbGuardLog);
          }
          signal.throwIfAborted();

          if (useDedup) {
            signal.throwIfAborted();
            const dedup = await landDedupArtifact({
              ...dedupLandOptions,
              localFilePath: packedLocalPath,
            });
            landed = dedup;
            landedEncrypted = useEncryptedLand;
            dedupRunStats = {
              packedSize: dedup.packedSize,
              newStoredBytes: dedup.stats.newStoredBytes,
            };
          } else {
            // Converge every database run on the same local-artifact landing path as
            // volume archives (age, S3, peer/mailbox, SSH destination, unchanged skip).
            let landPath = packedLocalPath;
            let landName = archiveName;
            let encrypted = false;
            let landSourceSha256: string | undefined;
            let landKnownSha256: string | undefined = packInspection.sha256;
            if (useEncryptedLand) {
              const materialized = await materializeLocalArtifact({
                hashSource: unchangedSkipEnabled,
                enableEncryption: true,
                archiveName,
                localPath: packedLocalPath,
                historyId,
                knownSourceSha256: packInspection.sha256,
                signal,
              });
              encryptTmpPaths.push(...materialized.tmpPaths);
              landPath = materialized.localPath;
              landName = materialized.archiveName;
              encrypted = materialized.encrypted;
              landSourceSha256 = materialized.sourceSha256;
              landKnownSha256 = materialized.artifactSha256;
            }
            signal.throwIfAborted();
            landed = directLanding
              ? await directLanding.commit({ sha256: packInspection.sha256 })
              : await landLocalFileArtifact({
                  localFilePath: landPath,
                  archiveName: landName,
                  destinationKind: destinationKind as 'local' | 'server' | 's3' | 'peer',
                  localDestination,
                  remoteDestination,
                  destinationServer: config.destinationServer,
                  destSsh,
                  s3DestProfile,
                  s3DestinationPrefix,
                  destinationPeer: config.destinationPeer,
                  peerPrefix: peerPrefix || '',
                  clearStalePeerDeletes: true,
                  bandwidthLimitKbps,
                  unchangedSkip: unchangedSkipFor(encrypted, landSourceSha256),
                  knownSha256: landKnownSha256,
                  signal,
                });
            landedEncrypted = encrypted;
          }
        }
        objectCountsLine = await probe.finish();
      } catch (error) {
        await directLanding?.discard();
        throw error;
      }

      // Remote sqlite3-less hosts fall back to cp and print a warning on
      // stderr; keep it in the backup log instead of discarding it.
      const dumpStderrLog = packStderr?.trim()
        ? `--- dump stderr ---\n${packStderr.trim()}`
        : '';
      if (landed.cleanupDestIdentity) {
        cleanupDestIdentity = landed.cleanupDestIdentity;
      }
      destSsh = landed.destSsh;
      usedMethod = directLanding
        ? `database-${landed.usedMethod}`
        : `database-${landed.usedMethod}${landedEncrypted ? '-age' : ''}`;
      artifactPath = landed.artifactPath;
      mailboxPending = Boolean(landed.mailboxPending);
      artifactSha256 = landed.artifactSha256;
      landProvenance = landProvenanceOf(landed);
      if (sourceKind === 'server' && destinationKind === 'server') {
        transferMode = 'relay';
        transferModeReason = S2S_RELAY_REASON_DATABASE;
      }
      backupResult = {
        stdout: [
          `Engine: ${dbConn.engine}`,
          `Database: ${dbConn.database}`,
          `Client: ${dbConn.client}`,
          dedupMode?.logLine ?? null,
          packLog,
          ...dumpWarnings,
          objectCountsLine || null,
          `Packed size: ${packBytes} bytes`,
          selfTestLine || null,
          // A remote dump always streams through this host first, even when the
          // destination is another server (relay, not ephemeral).
          transferModeReason
            ? transferModeSummary('relay', transferModeReason)
            : '',
          landedEncrypted ? 'Encryption: age' : '',
          landed.stdout,
          dumpStderrLog,
          // Repeat at the end: the 512 KiB log cap keeps the tail only.
          transferModeReason
            ? transferModeSummary('relay', transferModeReason)
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: '',
      };
    } else if (sourceType === 'docker_volume') {
      const archiveName = `${config.sourcePath}.tar.gz`;
      // Deduplicated runs stream the volume tar straight into the chunk store
      // unless the temp dir clearly has room to stage it first.
      const dedupMode = useDedup
        ? await decideDedupArchiveMode(config.id, 'volume archive')
        : null;
      if (dedupMode) liveLog(dedupMode.logLine);
      const streamDedup = dedupMode?.mode === 'stream';
      // Same direct landing as database dumps: a local, unencrypted destination
      // is written in place instead of staging in os.tmpdir() and copying.
      const directLanding =
        destinationKind === 'local' &&
        localDestination &&
        !useEncryptedLand &&
        !useDedup
          ? await prepareDirectLocalArtifact({ localDestination, archiveName })
          : null;

      let packInspection!: ArtifactInspection;
      let packBytes = 0;
      let packStderr = '';
      let packLog: string;
      let landed: Awaited<ReturnType<typeof landLocalFileArtifact>>;
      let landedEncrypted = false;
      let selfTestLine = '';

      try {
        let remoteTarget: SshCommandTarget | null = null;
        let volumeHostLabel = '';
        if (sourceKind === 'local') {
          console.log(`Streaming local Docker volume: ${config.sourcePath}`);
        } else {
          if (!config.server) {
            throw new Error('Source server required for docker volume backup');
          }
          if (!sourceSsh) {
            sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
          }

          const privateKey = await resolvePrivateKeyForServer(normalizeServer(config.server));
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;

          volumeHostLabel =
            config.server.name?.trim() || config.server.host?.trim() || 'the source server';
          console.log(`Streaming Docker volume from ${volumeHostLabel}: ${config.sourcePath}`);
          remoteTarget = {
            username: config.server.username,
            host: config.server.host,
            port: config.server.port,
            identityKeyPath: keyPath,
          };
        }

        const dedupLandOptions = {
          archiveName,
          destinationKind,
          localDestination,
          remoteDestination,
          destinationServer: config.destinationServer,
          destSsh,
          s3DestProfile,
          s3DestinationPrefix,
          configId: config.id,
          destinationPath: config.destinationPath,
          destinationPeer: config.destinationPeer,
          peerPrefix: peerPrefix || '',
          historyId,
          encrypt: useEncryptedLand,
          bandwidthLimitKbps,
          signal,
        };

        if (streamDedup) {
          signal.throwIfAborted();
          const sourceSession = sourceSsh;
          const streamed = await landStreamedDedupArchive({
            produce: (sink, produceSignal) =>
              remoteTarget
                ? streamDockerVolume({
                    ssh: sourceSession!,
                    volumeName: config.sourcePath,
                    sink,
                    target: remoteTarget,
                    excludePatterns,
                    hostLabel: volumeHostLabel,
                    bandwidthLimitKbps,
                    archiveName,
                    signal: produceSignal,
                  })
                : streamDockerVolumeLocal(config.sourcePath, excludePatterns, undefined, {
                    sink,
                    archiveName,
                    signal: produceSignal,
                  }),
            land: (stream) => landDedupArtifact({ ...dedupLandOptions, stream }),
          });
          packInspection = streamed.produced.inspection;
          packBytes = streamed.produced.bytes;
          packStderr = streamed.produced.stderr;
          packLog = remoteTarget
            ? `Streamed docker volume ${config.sourcePath} from ${volumeHostLabel} over SSH into deduplicated storage (no temp archive on the source or this host)`
            : `Streamed docker volume ${config.sourcePath} from this host's Docker socket into deduplicated storage (no temp archive)`;
          selfTestLine = packInspection.selfTest
            ? formatArchiveSelfTest(packInspection.selfTest)
            : '';
          landed = streamed.landed;
          landedEncrypted = useEncryptedLand;
          dedupRunStats = {
            packedSize: streamed.landed.packedSize,
            newStoredBytes: streamed.landed.stats.newStoredBytes,
          };
        } else {
          let packedLocalPath: string;
          if (!remoteTarget) {
            const packed = await packDockerVolumeLocal(
              config.sourcePath,
              excludePatterns,
              undefined,
              { outputPath: directLanding?.outputPath, archiveName, signal }
            );
            localDockerTmpDir = packed.localTmpDir;
            packedLocalPath = packed.localArchivePath;
            packInspection = packed.inspection;
            packBytes = packed.bytes;
            packStderr = packed.stderr;
            packLog = `Streaming docker volume ${config.sourcePath} from this host's Docker socket`;
          } else {
            const packTmpDir = directLanding
              ? null
              : await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-'));
            localDockerTmpDir = packTmpDir;
            const packed = await packDockerVolume({
              ssh: sourceSsh!,
              volumeName: config.sourcePath,
              outputPath: directLanding?.outputPath ?? path.join(packTmpDir!, archiveName),
              archiveName,
              target: remoteTarget,
              excludePatterns,
              hostLabel: volumeHostLabel,
              bandwidthLimitKbps,
              signal,
            });
            packedLocalPath = packed.localArchivePath;
            packInspection = packed.inspection;
            packBytes = packed.bytes;
            packStderr = packed.stderr;
            packLog = `Streaming docker volume ${config.sourcePath} from ${volumeHostLabel} over SSH (no temp space used on the source)`;
          }

          // The producer already self-tested the plaintext stream (including the
          // `.partial` file for a direct local landing) before encryption/rename,
          // so a truncated volume tar fails the run.
          const volumeSelfTest = packInspection.selfTest;
          selfTestLine = volumeSelfTest ? formatArchiveSelfTest(volumeSelfTest) : '';
          signal.throwIfAborted();

          if (useDedup) {
            signal.throwIfAborted();
            const dedup = await landDedupArtifact({
              ...dedupLandOptions,
              localFilePath: packedLocalPath,
            });
            landed = dedup;
            landedEncrypted = useEncryptedLand;
            dedupRunStats = {
              packedSize: dedup.packedSize,
              newStoredBytes: dedup.stats.newStoredBytes,
            };
          } else {
            let landPath = packedLocalPath;
            let landName = archiveName;
            let encrypted = false;
            let landSourceSha256: string | undefined;
            let landKnownSha256: string | undefined = packInspection.sha256;
            if (useEncryptedLand) {
              const materialized = await materializeLocalArtifact({
                hashSource: unchangedSkipEnabled,
                enableEncryption: true,
                archiveName,
                localPath: packedLocalPath,
                historyId,
                knownSourceSha256: packInspection.sha256,
                signal,
              });
              encryptTmpPaths.push(...materialized.tmpPaths);
              landPath = materialized.localPath;
              landName = materialized.archiveName;
              encrypted = materialized.encrypted;
              landSourceSha256 = materialized.sourceSha256;
              landKnownSha256 = materialized.artifactSha256;
            }
            signal.throwIfAborted();
            landed = directLanding
              ? await directLanding.commit({ sha256: packInspection.sha256 })
              : await landLocalFileArtifact({
                  localFilePath: landPath,
                  archiveName: landName,
                  destinationKind: destinationKind as 'local' | 'server' | 's3' | 'peer',
                  localDestination,
                  remoteDestination,
                  destinationServer: config.destinationServer,
                  destSsh,
                  s3DestProfile,
                  s3DestinationPrefix,
                  destinationPeer: config.destinationPeer,
                  peerPrefix: peerPrefix || '',
                  clearStalePeerDeletes: true,
                  bandwidthLimitKbps,
                  unchangedSkip: unchangedSkipFor(encrypted, landSourceSha256),
                  knownSha256: landKnownSha256,
                  signal,
                });
            landedEncrypted = encrypted;
          }
        }
      } catch (error) {
        await directLanding?.discard();
        throw error;
      }

      if (landed.cleanupDestIdentity) {
        cleanupDestIdentity = landed.cleanupDestIdentity;
      }
      destSsh = landed.destSsh;
      usedMethod = directLanding
        ? `docker-${landed.usedMethod}`
        : `docker-${landed.usedMethod}${landedEncrypted ? '-age' : ''}`;
      artifactPath = landed.artifactPath;
      mailboxPending = Boolean(landed.mailboxPending);
      artifactSha256 = landed.artifactSha256;
      landProvenance = landProvenanceOf(landed);
      if (sourceKind === 'server' && destinationKind === 'server') {
        transferMode = 'relay';
        transferModeReason = S2S_RELAY_REASON_VOLUME;
      }
      backupResult = {
        stdout: [
          `Volume: ${config.sourcePath}`,
          dedupMode?.logLine ?? null,
          packLog,
          `Packed size: ${packBytes} bytes`,
          selfTestLine || null,
          // From a source server the archive always streams to this host first,
          // even when the destination is another server (relay, not ephemeral).
          transferModeReason
            ? transferModeSummary('relay', transferModeReason)
            : '',
          landedEncrypted ? 'Encryption: age' : '',
          landed.stdout,
          packStderr?.trim() ? `--- pack stderr ---\n${packStderr.trim()}` : '',
          // Repeat at the end: the 512 KiB log cap keeps the tail only.
          transferModeReason
            ? transferModeSummary('relay', transferModeReason)
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: '',
      };
    } else if (useEncryptedLand || useDedup) {
      // Path (or any remaining) source → single archive → land (or chunk-land)
      let incrementalHandled = false;
      let fallbackLog = '';

      // Land an incremental member stream (local/server/S3 path sources): the
      // producer reuses catalogued files and fetches only the rest; the catalog
      // is committed only after the manifest landed.
      const landIncrementalPathMembers = async (input: {
        adapter: PathSourceAdapter;
        listing: PathSourceListing;
        rootName: string;
        archiveName: string;
        catalogSourceKind: string;
        catalogSourceServerId: string | null;
        catalogSourcePath: string;
        headerLines: string[];
      }): Promise<void> => {
        const incremental = createIncrementalPathProducer({
          configId: config.id,
          rootName: input.rootName,
          destinationKey: incrementalDestinationKey(config),
          adapter: input.adapter,
          listing: input.listing,
          excludePatterns,
          sourceKind: input.catalogSourceKind,
          sourceServerId: input.catalogSourceServerId,
          sourcePath: input.catalogSourcePath,
          bandwidthLimitKbps,
        });
        const dedup = await landDedupArtifact({
          members: incremental.factory,
          archiveName: input.archiveName,
          destinationKind,
          localDestination,
          remoteDestination,
          destinationServer: config.destinationServer,
          destSsh,
          s3DestProfile,
          s3DestinationPrefix,
          configId: config.id,
          destinationPath: config.destinationPath,
          destinationPeer: config.destinationPeer,
          peerPrefix: peerPrefix || '',
          historyId,
          encrypt: useEncryptedLand,
          bandwidthLimitKbps,
          signal,
        });
        const catalogWarning = await incremental
          .commitCatalog()
          .catch((error: unknown) =>
            `Incremental catalog write failed: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        const landed = dedup;
        dedupRunStats = {
          packedSize: dedup.packedSize,
          newStoredBytes: dedup.stats.newStoredBytes,
        };
        if (landed.cleanupDestIdentity) {
          cleanupDestIdentity = landed.cleanupDestIdentity;
        }
        destSsh = landed.destSsh;
        usedMethod = `path-${landed.usedMethod}${useEncryptedLand ? '-age' : ''}`;
        artifactPath = landed.artifactPath;
        mailboxPending = Boolean(landed.mailboxPending);
        artifactSha256 = landed.artifactSha256;
        landProvenance = landProvenanceOf(landed);
        if (sourceKind === 'server' && destinationKind === 'server') {
          transferMode = 'relay';
          transferModeReason = S2S_RELAY_REASON_DEDUP;
        }
        backupResult = {
          stdout: [
            transferModeReason
              ? transferModeSummary('relay', transferModeReason)
              : '',
            useEncryptedLand ? `Encryption: age` : '',
            ...input.headerLines,
            'Archive built from source listing (tar-member-fastcdc-v1)',
            catalogWarning || '',
            landed.stdout,
            // Repeat at the end: the 512 KiB log cap keeps the tail only.
            transferModeReason
              ? transferModeSummary('relay', transferModeReason)
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
      };

      // Deduplicated local/server path backups transmit only new/changed files
      // and build the tar stream from a deterministic member producer (no
      // full-tree temp dir or archive file). S3 sources have their own adapter below.
      if (
        useDedup &&
        sourceType === 'path' &&
        (sourceKind === 'local' || sourceKind === 'server')
      ) {
        const archiveBase = slugifyArchiveBase(config.name || 'backup');
        const archiveName = `${archiveBase}.tar.gz`;
        const isLinkedCopy = Boolean(config.copyOfConfigId);
        const rootName = stableArchiveRootName(
          isLinkedCopy
            ? config.linkedCopy?.parentSourcePath ?? config.sourcePath
            : config.sourcePath,
          archiveBase
        );
        let adapter: PathSourceAdapter | null = null;
        if (sourceKind === 'local') {
          adapter = createLocalPathSourceAdapter({
            rootPath: expandLocalPath(config.sourcePath),
          });
        } else if (sourceKind === 'server' && config.server) {
          if (!sourceSsh) {
            sourceSsh = await connectToServer(
              normalizeServer(config.server),
              sshConnectOptions
            );
          }
          const probe = await probeGnuRemoteTools(async (command, probeOptions) => {
            const result = await sourceSsh!.execCommand(command, {
              signal: probeOptions?.signal ?? signal,
            });
            return { code: result.code, stdout: result.stdout, stderr: result.stderr };
          }, config.sourcePath, signal);
          if (!probe.ok) {
            signal.throwIfAborted();
            const detail =
              probe.kind === 'tools'
                ? ` (needs GNU find and tar): ${probe.reason}`
                : `: ${probe.reason}`;
            fallbackLog = `Incremental source listing unavailable${detail}; ${FULL_TAR_FALLBACK_SUFFIX}`;
          } else {
            const privateKey = await resolvePrivateKeyForServer(
              normalizeServer(config.server)
            );
            const { path: keyPath, cleanup: cleanupKeyFile } =
              await writeTemporarySshIdentityFile(privateKey);
            cleanupIdentity = cleanupKeyFile;
            adapter = createServerPathSourceAdapter({
              remotePath: config.sourcePath,
              target: {
                username: config.server.username,
                host: config.server.host,
                port: config.server.port,
                identityKeyPath: keyPath,
              },
            });
          }
        }
        let listing: PathSourceListing | null = null;
        if (adapter) {
          signal.throwIfAborted();
          try {
            listing = await adapter.list({ excludePatterns, signal });
            signal.throwIfAborted();
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof IncrementalSourceFallbackError) {
              fallbackLog = `Incremental source listing unavailable: ${error.reason}; ${FULL_TAR_FALLBACK_SUFFIX}`;
              listing = null;
              if (cleanupIdentity) {
                await cleanupIdentity().catch(() => {});
                cleanupIdentity = undefined;
              }
            } else {
              throw error;
            }
          }
        }
        if (adapter && listing) {
          signal.throwIfAborted();
          const catalogSourceKind = isLinkedCopy
            ? `linked-copy:${config.copyOfConfigId}`
            : sourceKind;
          const catalogSourceServerId =
            !isLinkedCopy && sourceKind === 'server'
              ? config.serverId ?? config.server?.id ?? null
              : null;
          const catalogSourcePath = isLinkedCopy
            ? normalizeIncrementalSourcePath(
                sourceKind,
                config.linkedCopy?.parentDestinationPath ?? config.sourcePath
              )
            : normalizeIncrementalSourcePath(sourceKind, config.sourcePath);
          await landIncrementalPathMembers({
            adapter,
            listing,
            rootName,
            archiveName,
            catalogSourceKind,
            catalogSourceServerId,
            catalogSourcePath,
            headerLines: [],
          });
          incrementalHandled = true;
        }
      }

      // Deduplicated path backups from an S3 prefix: list the prefix, reuse
      // catalogued objects (size + ETag + LastModified) and stream only new or
      // changed objects from GetObject as tar members (no temp tree/archive).
      // Linked copies keep the classic path (step 4 of the streaming plan).
      if (
        !incrementalHandled &&
        useDedup &&
        sourceType === 'path' &&
        sourceKind === 's3' &&
        s3SourceProfile &&
        !config.copyOfConfigId
      ) {
        signal.throwIfAborted();
        const archiveBase = slugifyArchiveBase(config.name || 'backup');
        const archiveName = `${archiveBase}.tar.gz`;
        const rootName = stableArchiveRootName(config.sourcePath, archiveBase);
        const normalizedSourceProfile = normalizeS3ProfileFields(s3SourceProfile);
        const sourcePrefix = normalizeS3Prefix(config.sourcePath);
        const lease = await acquireS3Client(normalizedSourceProfile);
        try {
          const adapter = createS3PathSourceAdapter({
            client: lease.client,
            bucket: normalizedSourceProfile.bucket,
            prefix: sourcePrefix,
          });
          let listing: S3PathSourceListing | null = null;
          try {
            listing = await adapter.list({ excludePatterns, signal });
            signal.throwIfAborted();
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof IncrementalSourceFallbackError) {
              fallbackLog = `Incremental source listing unavailable: ${error.reason}; using full transfer`;
            } else {
              throw error;
            }
          }
          if (listing) {
            await landIncrementalPathMembers({
              adapter,
              listing,
              rootName,
              archiveName,
              catalogSourceKind: 's3',
              catalogSourceServerId: s3SourceCatalogServerId({
                profileId: config.sourceS3ProfileId ?? config.sourceS3Profile?.id ?? null,
                endpoint: normalizedSourceProfile.endpoint,
                bucket: normalizedSourceProfile.bucket,
              }),
              catalogSourcePath: normalizeIncrementalSourcePath('s3', sourcePrefix || '/'),
              headerLines: [
                `S3 source: ${formatS3ArtifactPath(normalizedSourceProfile.bucket, sourcePrefix)}`,
                `S3 source listing: ${listing.objectCount} objects, ${listing.objectCount - listing.excludedCount} included (${listing.includedBytes} bytes), ${listing.excludedCount} excluded by patterns`,
                ...listing.notes,
              ],
            });
            incrementalHandled = true;
          }
        } finally {
          lease.release();
        }
      }

      // Fallback for local/server sources without a usable listing: stream one
      // full `tar -cf -` from the source straight into the chunk store (no
      // temporary tree or archive on this host or on the source).
      if (
        !incrementalHandled &&
        fallbackLog &&
        useDedup &&
        sourceType === 'path' &&
        (sourceKind === 'local' || (sourceKind === 'server' && config.server))
      ) {
        signal.throwIfAborted();
        const archiveBase = slugifyArchiveBase(config.name || 'backup');
        const archiveName = `${archiveBase}.tar.gz`;
        const rootName = stableArchiveRootName(
          config.copyOfConfigId
            ? config.linkedCopy?.parentSourcePath ?? config.sourcePath
            : config.sourcePath,
          archiveBase
        );
        let fullTarSource: FullTarSource;
        if (sourceKind === 'local') {
          const localRoot = path.resolve(expandLocalPath(config.sourcePath));
          fullTarSource = {
            kind: 'local',
            sourcePath: localRoot,
            rootType: await probeFullTarLocalSource(localRoot),
            gzip: false,
            run: (runOptions) =>
              streamCommandOutput({
                argv: ['sh', '-c', runOptions.command],
                stdin: runOptions.stdin,
                signal: runOptions.signal,
                stderrLimit: runOptions.stderrLimit,
                label: runOptions.label,
              }),
          };
        } else {
          const server = config.server!;
          if (!sourceSsh) {
            sourceSsh = await connectToServer(normalizeServer(server), sshConnectOptions);
          }
          const probe = await probeFullTarRemoteSource(
            async (command, probeOptions) => {
              const result = await sourceSsh!.execCommand(command, {
                signal: probeOptions?.signal ?? signal,
              });
              return { code: result.code, stdout: result.stdout, stderr: result.stderr };
            },
            config.sourcePath,
            signal
          );
          if (cleanupIdentity) {
            await cleanupIdentity().catch(() => {});
            cleanupIdentity = undefined;
          }
          const privateKey = await resolvePrivateKeyForServer(normalizeServer(server));
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          const target = {
            username: server.username,
            host: server.host,
            port: server.port,
            identityKeyPath: keyPath,
          };
          fullTarSource = {
            kind: 'server',
            sourcePath: config.sourcePath,
            rootType: probe.rootType,
            gzip: probe.gzip,
            run: (runOptions) =>
              streamRemoteCommandOutput({
                ...target,
                remoteCommand: runOptions.command,
                stdin: runOptions.stdin,
                signal: runOptions.signal,
                bandwidthLimitKbps: runOptions.bandwidthLimitKbps,
                stderrLimit: runOptions.stderrLimit,
                label: runOptions.label,
              }),
          };
        }
        const fullTar = createFullTarPathProducer({
          rootName,
          source: fullTarSource,
          excludePatterns,
          bandwidthLimitKbps,
        });
        const dedup = await landDedupArtifact({
          members: fullTar.factory,
          archiveName,
          destinationKind,
          localDestination,
          remoteDestination,
          destinationServer: config.destinationServer,
          destSsh,
          s3DestProfile,
          s3DestinationPrefix,
          configId: config.id,
          destinationPath: config.destinationPath,
          destinationPeer: config.destinationPeer,
          peerPrefix: peerPrefix || '',
          historyId,
          encrypt: useEncryptedLand,
          bandwidthLimitKbps,
          signal,
        });
        dedupRunStats = {
          packedSize: dedup.packedSize,
          newStoredBytes: dedup.stats.newStoredBytes,
        };
        if (dedup.cleanupDestIdentity) {
          cleanupDestIdentity = dedup.cleanupDestIdentity;
        }
        destSsh = dedup.destSsh;
        usedMethod = `path-${dedup.usedMethod}${useEncryptedLand ? '-age' : ''}`;
        artifactPath = dedup.artifactPath;
        mailboxPending = Boolean(dedup.mailboxPending);
        artifactSha256 = dedup.artifactSha256;
        landProvenance = landProvenanceOf(dedup);
        if (sourceKind === 'server' && destinationKind === 'server') {
          transferMode = 'relay';
          transferModeReason = S2S_RELAY_REASON_DEDUP;
        }
        backupResult = {
          stdout: [
            transferModeReason ? transferModeSummary('relay', transferModeReason) : '',
            useEncryptedLand ? `Encryption: age` : '',
            fallbackLog,
            'Archive built from a full source tar stream (tar-member-fastcdc-v1)',
            dedup.stdout,
            // Repeat at the end: the 512 KiB log cap keeps the tail only.
            transferModeReason ? transferModeSummary('relay', transferModeReason) : '',
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
        incrementalHandled = true;
      }

      if (!incrementalHandled) {
        let localSourceDir: string | null = null;
        let pathTmpDir: string | null = null;

        if (sourceKind === 'local') {
          localSourceDir = expandLocalPath(config.sourcePath);
        } else if (sourceKind === 'server' && config.server) {
          if (!sourceSsh) {
            sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
          }
          const privateKey = await resolvePrivateKeyForServer(normalizeServer(config.server));
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          pathTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-'));
          encryptTmpPaths.push(pathTmpDir);
          localSourceDir = path.join(
            pathTmpDir,
            stableArchiveRootName(config.sourcePath, slugifyArchiveBase(config.name || 'backup'))
          );
          const pullDir = sourceIsFile ? path.join(pathTmpDir, '.pull') : localSourceDir;
          await fs.mkdir(pullDir, { recursive: true });
          const pull = await pullPathFromServer({
            ssh: sourceSsh,
            server: config.server,
            remotePath: config.sourcePath,
            localDestination: pullDir,
            keyPath,
            excludePatterns,
            bandwidthLimitKbps,
            signal,
            ...copyMode,
          });
          if (sourceIsFile) {
            await fs.rename(singleFileInTree(pullDir, config.sourcePath), localSourceDir);
          }
          fallbackLog = [fallbackLog, transferWarnings(pull.stdout)].filter(Boolean).join('\n');
        } else if (sourceKind === 's3' && s3SourceProfile) {
          pathTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3src-'));
          encryptTmpPaths.push(pathTmpDir);
          localSourceDir = path.join(
            pathTmpDir,
            stableArchiveRootName(config.sourcePath, slugifyArchiveBase(config.name || 'backup'))
          );
          await fs.mkdir(localSourceDir, { recursive: true });
          await downloadPrefix(s3SourceProfile, normalizeS3Prefix(config.sourcePath), localSourceDir, {
            signal,
            tree: s3SourceTree,
          });
        } else {
          throw new Error('Unsupported source for encrypted path backup');
        }

        const archiveBase = slugifyArchiveBase(config.name || 'backup');
        const packed = await packLocalPathArchive({
          hashSource: unchangedSkipEnabled,
          sourcePath: localSourceDir!,
          archiveBaseName: archiveBase,
          // With dedup the chunks are encrypted individually; the packed archive stays plain.
          enableEncryption: useEncryptedLand && !useDedup,
          excludePatterns,
          historyId,
          signal,
        });
        encryptTmpPaths.push(packed.tmpDir);

        signal.throwIfAborted();
        let landed: LandLocalFileArtifactResult;
        if (useDedup) {
          const dedup = await landDedupArtifact({
            localFilePath: packed.localPath,
            archiveName: packed.archiveName,
            destinationKind,
            localDestination,
            remoteDestination,
            destinationServer: config.destinationServer,
            destSsh,
            s3DestProfile,
            s3DestinationPrefix,
            configId: config.id,
            destinationPath: config.destinationPath,
            destinationPeer: config.destinationPeer,
            peerPrefix: peerPrefix || '',
            historyId,
            encrypt: useEncryptedLand,
            bandwidthLimitKbps,
            signal,
          });
          landed = dedup;
          dedupRunStats = {
            packedSize: dedup.packedSize,
            newStoredBytes: dedup.stats.newStoredBytes,
          };
        } else {
          landed = await landLocalFileArtifact({
            localFilePath: packed.localPath,
            archiveName: packed.archiveName,
            destinationKind: destinationKind as 'local' | 'server' | 's3' | 'peer',
            localDestination,
            remoteDestination,
            destinationServer: config.destinationServer,
            destSsh,
            s3DestProfile,
            s3DestinationPrefix,
            destinationPeer: config.destinationPeer,
            peerPrefix: peerPrefix || '',
            clearStalePeerDeletes: true,
            bandwidthLimitKbps,
            unchangedSkip: unchangedSkipFor(packed.encrypted, packed.sourceSha256),
            knownSha256: packed.artifactSha256,
            signal,
          });
        }
        if (landed.cleanupDestIdentity) {
          cleanupDestIdentity = landed.cleanupDestIdentity;
        }
        destSsh = landed.destSsh;
        usedMethod = useDedup
          ? `path-${landed.usedMethod}${useEncryptedLand ? '-age' : ''}`
          : `path-${landed.usedMethod}-age`;
        artifactPath = landed.artifactPath;
        mailboxPending = Boolean(landed.mailboxPending);
        artifactSha256 = landed.artifactSha256;
        landProvenance = landProvenanceOf(landed);
        if (sourceKind === 'server' && destinationKind === 'server') {
          transferMode = 'relay';
          transferModeReason = useDedup ? S2S_RELAY_REASON_DEDUP : S2S_RELAY_REASON_ENCRYPTED;
        }
        backupResult = {
          stdout: [
            transferModeReason
              ? transferModeSummary('relay', transferModeReason)
              : '',
            useEncryptedLand ? `Encryption: age` : '',
            fallbackLog,
            ...packed.warnings,
            packed.selfTest ? formatArchiveSelfTest(packed.selfTest) : '',
            landed.stdout,
            // Repeat at the end: the 512 KiB log cap keeps the tail only.
            transferModeReason
              ? transferModeSummary('relay', transferModeReason)
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
      }
    } else if (sourceKind === 'local' && destinationKind === 'local' && localDestination) {
      const localSource = expandLocalPath(config.sourcePath);
      backupResult = await localPathCopy(
        localSource,
        localDestination,
        excludePatterns,
        deleteExtraneous,
        linkDest,
        bandwidthLimitKbps,
        signal,
        preserveMetadata,
        copyMode,
        mirrorProtection.filters
      );
      usedMethod = 'local-rsync';
      artifactPath = localDestination;
    } else if (sourceKind === 'local' && destinationKind === 'server' && config.destinationServer && remoteDestination) {
      if (!destSsh) {
        destSsh = await connectToServer(
          normalizeServer(config.destinationServer),
          sshConnectOptions
        );
      }
      const destKey = await resolvePrivateKeyForServer(normalizeServer(config.destinationServer));
      const { path: destKeyPath, cleanup: cleanupDestKey } =
        await writeTemporarySshIdentityFile(destKey);
      cleanupDestIdentity = cleanupDestKey;

      const localSource = expandLocalPath(config.sourcePath);
      const push = await pushPathToServer({
        ssh: destSsh,
        server: config.destinationServer,
        localSource,
        remoteDestination,
        keyPath: destKeyPath,
        excludePatterns,
        deleteExtraneous,
        protectFilters: mirrorProtection.filters,
        preserveMetadata,
        linkDest,
        bandwidthLimitKbps,
        signal,
        ...copyMode,
      });
      backupResult = push;
      usedMethod = `push-${push.method}`;
      artifactPath = remoteDestination;
    } else if (sourceKind === 'server' && destinationKind === 'local' && config.server && localDestination) {
      if (!sourceSsh) {
        sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
      }
      const privateKey = await resolvePrivateKeyForServer(normalizeServer(config.server));
      const { path: keyPath, cleanup: cleanupKeyFile } = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = cleanupKeyFile;

      const pull = await pullPathFromServer({
        ssh: sourceSsh,
        server: config.server,
        remotePath: config.sourcePath,
        localDestination,
        keyPath,
        excludePatterns,
        deleteExtraneous,
        protectFilters: mirrorProtection.filters,
        preserveMetadata,
        linkDest,
        bandwidthLimitKbps,
        signal,
        ...copyMode,
      });
      backupResult = pull;
      usedMethod = pull.method;
      artifactPath = localDestination;
    } else if (
      sourceKind === 'server' &&
      destinationKind === 'server' &&
      config.server &&
      config.destinationServer &&
      remoteDestination
    ) {
      // Dispose pre-opened sessions; transferServerToServer manages its own
      if (sourceSsh) {
        sourceSsh.dispose();
        sourceSsh = null;
      }
      if (destSsh) {
        destSsh.dispose();
        destSsh = null;
      }

      const transfer = await transferServerToServer({
        sourceServer: config.server,
        destServer: config.destinationServer,
        sourcePath: config.sourcePath,
        destPath: remoteDestination,
        excludePatterns,
        deleteExtraneous,
        protectFilters: mirrorProtection.filters,
        preserveMetadata,
        linkDest,
        bandwidthLimitKbps,
        signal,
        ...copyMode,
        connectOptions: sshConnectOptions,
      });
      backupResult = { stdout: transfer.stdout, stderr: transfer.stderr };
      usedMethod = `s2s-${transfer.mode}`;
      transferMode = transfer.mode;
      transferModeReason = transfer.reason ?? null;
      artifactPath = remoteDestination;
    } else if (sourceKind === 'local' && destinationKind === 's3' && s3DestProfile && s3DestinationPrefix != null) {
      const localSource = expandLocalPath(config.sourcePath);
      // A single file is stored under its name; exclude patterns select inside folders.
      const uploaded = await uploadDirectory(s3DestProfile, localSource, s3DestinationPrefix, {
        bandwidthLimitKbps,
        signal,
        excludePatterns: sourceIsFile ? [] : excludePatterns,
        writeManifest: true,
      });
      usedMethod = 'local-s3';
      s3TreeStats = uploaded;
      artifactSha256 = uploaded.manifestSha256;
      artifactPath = formatS3ArtifactPath(s3DestProfile.bucket, s3DestinationPrefix);
      backupResult = {
        stdout: [
          `Local source: ${localSource}`,
          `S3: ${artifactPath}`,
          `Files: ${uploaded.fileCount}`,
          `Total size: ${uploaded.totalSize} bytes`,
          buildSkippedSymlinkWarning(uploaded.skippedSymlinks),
          ...uploaded.warnings,
        ]
          .filter(Boolean)
          .join('\n'),
        stderr: '',
      };
    } else if (
      sourceKind === 'server' &&
      destinationKind === 's3' &&
      config.server &&
      s3DestProfile &&
      s3DestinationPrefix != null
    ) {
      if (!sourceSsh) {
        sourceSsh = await connectToServer(normalizeServer(config.server), sshConnectOptions);
      }
      const privateKey = await resolvePrivateKeyForServer(normalizeServer(config.server));
      const { path: keyPath, cleanup: cleanupKeyFile } = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = cleanupKeyFile;
      const relayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3-'));
      try {
        const pull = await pullPathFromServer({
          ssh: sourceSsh,
          server: config.server,
          remotePath: config.sourcePath,
          localDestination: relayDir,
          keyPath,
          excludePatterns,
          bandwidthLimitKbps,
          signal,
          ...copyMode,
        });
        const uploaded = await uploadDirectory(s3DestProfile, relayDir, s3DestinationPrefix, {
          bandwidthLimitKbps,
          signal,
          writeManifest: true,
        });
        usedMethod = 'server-s3';
        s3TreeStats = uploaded;
        artifactSha256 = uploaded.manifestSha256;
        artifactPath = formatS3ArtifactPath(s3DestProfile.bucket, s3DestinationPrefix);
        backupResult = {
          stdout: [
            `Remote source: ${config.sourcePath}`,
            `S3: ${artifactPath}`,
            `Files: ${uploaded.fileCount}`,
            `Total size: ${uploaded.totalSize} bytes`,
            buildSkippedSymlinkWarning(uploaded.skippedSymlinks),
            ...uploaded.warnings,
            pull.stdout?.trim() ? `--- pull stdout ---\n${pull.stdout.trim()}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
      } finally {
        await fs.rm(relayDir, { recursive: true, force: true }).catch(() => {});
      }
    } else if (sourceKind === 's3' && destinationKind === 'local' && s3SourceProfile && localDestination) {
      const sourcePrefix = normalizeS3Prefix(config.sourcePath);
      const downloaded = await downloadPrefix(s3SourceProfile, sourcePrefix, localDestination, {
        signal,
        tree: s3SourceTree,
      });
      usedMethod = 's3-local';
      s3TreeStats = downloaded;
      artifactPath = localDestination;
      backupResult = {
        stdout: [
          `S3 source: ${formatS3ArtifactPath(s3SourceProfile.bucket, sourcePrefix)}`,
          `Local path: ${localDestination}`,
          `Files: ${downloaded.fileCount}`,
          `Total size: ${downloaded.totalSize} bytes`,
        ].join('\n'),
        stderr: '',
      };
    } else if (
      sourceKind === 's3' &&
      destinationKind === 'server' &&
      s3SourceProfile &&
      config.destinationServer &&
      remoteDestination
    ) {
      const sourcePrefix = normalizeS3Prefix(config.sourcePath);
      const relayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3-'));
      try {
        const downloaded = await downloadPrefix(s3SourceProfile, sourcePrefix, relayDir, {
          signal,
          tree: s3SourceTree,
        });
        if (!destSsh) {
          destSsh = await connectToServer(
            normalizeServer(config.destinationServer),
            sshConnectOptions
          );
        }
        const destKey = await resolvePrivateKeyForServer(normalizeServer(config.destinationServer));
        const { path: destKeyPath, cleanup: cleanupDestKey } =
          await writeTemporarySshIdentityFile(destKey);
        cleanupDestIdentity = cleanupDestKey;
        const push = await pushPathToServer({
          ssh: destSsh,
          server: config.destinationServer,
          localSource: relayDir,
          remoteDestination,
          keyPath: destKeyPath,
          excludePatterns,
          linkDest,
          bandwidthLimitKbps,
          signal,
        });
        usedMethod = 's3-server';
        s3TreeStats = downloaded;
        artifactPath = remoteDestination;
        backupResult = {
          stdout: [
            `S3 source: ${formatS3ArtifactPath(s3SourceProfile.bucket, sourcePrefix)}`,
            `Remote path: ${remoteDestination}`,
            `Files: ${downloaded.fileCount}`,
            push.stdout?.trim() ? `--- push stdout ---\n${push.stdout.trim()}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
      } finally {
        await fs.rm(relayDir, { recursive: true, force: true }).catch(() => {});
      }
    } else if (
      sourceKind === 's3' &&
      destinationKind === 's3' &&
      s3SourceProfile &&
      s3DestProfile &&
      s3DestinationPrefix != null
    ) {
      const sourcePrefix = normalizeS3Prefix(config.sourcePath);
      const relayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3-'));
      try {
        const downloaded = await downloadPrefix(s3SourceProfile, sourcePrefix, relayDir, {
          signal,
          tree: s3SourceTree,
        });
        const uploaded = await uploadDirectory(s3DestProfile, downloaded.treePath, s3DestinationPrefix, {
          bandwidthLimitKbps,
          signal,
          excludePatterns,
          writeManifest: true,
        });
        usedMethod = 's3-s3';
        s3TreeStats = uploaded;
        artifactSha256 = uploaded.manifestSha256;
        artifactPath = formatS3ArtifactPath(s3DestProfile.bucket, s3DestinationPrefix);
        backupResult = {
          stdout: [
            `S3 source: ${formatS3ArtifactPath(s3SourceProfile.bucket, sourcePrefix)}`,
            `S3 dest: ${artifactPath}`,
            `Downloaded: ${downloaded.fileCount} files`,
            `Uploaded: ${uploaded.fileCount} files (${uploaded.totalSize} bytes)`,
            buildSkippedSymlinkWarning(uploaded.skippedSymlinks),
            ...uploaded.warnings,
          ]
            .filter(Boolean)
            .join('\n'),
          stderr: '',
        };
      } finally {
        await fs.rm(relayDir, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      throw new Error(`Unsupported transfer direction: ${sourceKind} → ${destinationKind}`);
    }

    // Transfer completed; the source has been read (and streamed to the
    // destination). Start stopped containers again before retention and
    // post-backup commands run.
    if (containerStopSession) {
      const session = containerStopSession;
      containerStopSession = null;
      containerStartFailure = await releaseContainerStops(session);
    }

    // Transfer completed; from here on a failure (retention, stats) must not
    // delete the artifact that was just written.
    landed = true;
    liveLog('Transfer completed.');

    const withoutRsync = backupResult.stdout.includes(SSH_TRANSFER_LOG_LINE);
    if (deleteExtraneous && !withoutRsync && !sourceIsFile) {
      backupResult = {
        ...backupResult,
        stdout: [`Mirror deletes: rsync --delete`, mirrorProtection.log, backupResult.stdout]
          .filter(Boolean)
          .join('\n'),
      };
    }

    if (linkDest && !withoutRsync && !usedMethod.includes('scp')) {
      backupResult = {
        ...backupResult,
        stdout: [
          `Incremental: unchanged files hard-linked from ${linkDest.replace(/^\.\.\//, '')}`,
          backupResult.stdout,
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }

    if (localDbTmpDir) {
      await cleanupLocalDbTmpDir(localDbTmpDir).catch((err) =>
        console.warn(`Failed to clean local db temp dir: ${err}`)
      );
      localDbTmpDir = null;
    }
    if (localDockerTmpDir) {
      await cleanupLocalDockerTmpDir(localDockerTmpDir).catch((err) =>
        console.warn(`Failed to clean local docker temp dir: ${err}`)
      );
      localDockerTmpDir = null;
    }

    console.log(`Backup completed for ${config.name} using ${usedMethod}`);

    // A cancel that arrived during the transfer stops here: the artifact was
    // written but retention must not run for a run the operator stopped.
    signal.throwIfAborted();

    livePhase('applying retention');
    liveLog('Applying retention…');
    // Version / file retention (shared with linked copies)
    const retention = await applyDestinationRetention({
      config,
      localDestination,
      remoteDestination,
      s3DestProfile,
      s3DestinationPrefix,
      destSsh,
      artifactPath,
      uploadSkipped: landProvenance.uploadSkipped,
      dedupHistoryUsed:
        Boolean(config.enableDedup) || (await configHasDedupHistory(config.id)),
      historyId,
    });
    destSsh = retention.destSsh;
    const fileRetentionLog = retention.fileRetentionLog;

    const isArchiveTransfer = isArchiveTransferMethod(usedMethod);
    const archiveStats = isArchiveTransfer
      ? parseArchiveTransferStats(backupResult.stdout)
      : null;
    const parsedOutput = dedupRunStats
      ? {
          fileCount: 1,
          totalSize: dedupRunStats.packedSize,
          transferredSize: dedupRunStats.newStoredBytes,
        }
      : isArchiveTransfer && destinationKind === 'local'
        ? {
            fileCount: 1,
            totalSize: (await fs.stat(artifactPath)).size,
            transferredSize: (await fs.stat(artifactPath)).size,
          }
        : s3TreeStats
          ? {
              fileCount: s3TreeStats.fileCount,
              totalSize: s3TreeStats.totalSize,
              transferredSize: s3TreeStats.totalSize,
            }
          : archiveStats ?? parseRsyncOutput(backupResult.stdout);
    if (landProvenance.uploadSkipped) {
      // Nothing was sent: the destination already holds these bytes.
      parsedOutput.transferredSize = 0;
    }

    // Non-versioned peer destinations reuse the same object key. Older rows for
    // this key no longer describe what the friend stores; mark them removed
    // with a clear reason (and drop any stale delete queued for the key).
    if (destinationKind === 'peer' && !config.enableVersioning) {
      try {
        const {
          parsePeerArtifactPath,
          markSupersededPeerHistory,
          clearPeerDeletesForNewLanding,
        } = await import('@/lib/peer/retention');
        const parsedPeer = parsePeerArtifactPath(artifactPath);
        if (parsedPeer) {
          await clearPeerDeletesForNewLanding(parsedPeer.peerId, parsedPeer.objectKey);
          await markSupersededPeerHistory({
            peerId: parsedPeer.peerId,
            objectKey: parsedPeer.objectKey,
            currentHistoryId: historyId,
          });
        }
      } catch (error) {
        console.warn('Failed to mark superseded peer history:', error);
      }
    }

    // Post-backup commands run once the artifact is landed and retention ran,
    // before the success row is finalised so their output lands in the run log.
    // A failing hook never changes the outcome: the data is already safe.
    livePhase('post-backup');
    liveLog(
      config.postBackupCommands?.trim()
        ? 'Running post-backup commands…'
        : 'Finalizing backup…'
    );
    if (containerStartFailure) {
      const warning = `WARNING: Containers not started on ${containerStartFailure.hostLabel}: ${containerStartFailure.containers.join(', ')} (${containerStartFailure.error})`;
      if (!containerLogs.includes(warning)) {
        containerLogs.push(warning);
        liveLog(warning);
      }
    }
    const postBackupLog = await runConfiguredLifecycleHook({
      config,
      kind: 'postBackup',
      historyId,
      status: 'success',
      artifactPath,
      sourceSsh,
      signal,
      connectOptions: { onRetry: onSshConnectRetry },
    });

    await updateBackupHistorySuccess(historyId, {
      ...parsedOutput,
      logOutput: combineBackupLog(
        [linkedCopyLogHeader, preBackupLog].filter(Boolean).join('\n\n'),
        [bandwidthLog, diskSpaceLog, sshConnectLog.join('\n'), overlapLog, containerLogs.join('\n'), backupResult.stdout]
          .filter(Boolean)
          .join('\n'),
        transferLogMethod(usedMethod),
        fileRetentionLog,
        backupResult.stderr,
        postBackupLog
      ),
      artifactPath,
      artifactSha256,
      mailboxPending,
      transferMode,
      transferModeReason,
      ...landProvenance,
    });

    if (containerStartFailure) {
      sendContainersNotStartedAlert(containerStartFailure);
    }

    // Linked copies run after a successful parent, one at a time. Fire and
    // forget: the parent's history is already written and a failing copy must
    // never affect it. A copy itself never triggers copies (no chains).
    if (!config.copyOfConfigId) {
      void import('./linked-copy-runner')
        .then(({ triggerLinkedCopies }) =>
          triggerLinkedCopies({
            parentConfig: {
              id: config.id,
              name: config.name,
              destinationKind,
              copyOfConfigId: config.copyOfConfigId ?? null,
            },
            parentHistoryId: historyId,
            parentStatus: 'success',
          })
        )
        .catch((triggerError) => {
          console.error('Linked copies failed to start:', triggerError);
        });
    }
  } catch (error) {
    console.error(`Backup failed: ${error}`);
    if (containerStopSession) {
      const session = containerStopSession;
      containerStopSession = null;
      const releaseFailure = await releaseContainerStops(session);
      if (releaseFailure) containerStartFailure = releaseFailure;
    }
    if (
      !containerStartFailure &&
      error instanceof ContainerStopError &&
      error.cleanupFailure
    ) {
      containerStartFailure = error.cleanupFailure;
    }
    const cleanupLog = landed ? '' : await runFailedVersionCleanup(failedVersionCleanup);
    if (localDbTmpDir) {
      await cleanupLocalDbTmpDir(localDbTmpDir).catch(() => {});
    }
    if (localDockerTmpDir) {
      await cleanupLocalDockerTmpDir(localDockerTmpDir).catch(() => {});
    }
    // A user cancel / time limit aborts child processes, whose raw error only
    // says "signal SIGTERM". Store the meaningful reason instead, and keep the
    // interrupted stage's stderr in the log.
    const cancellation = cancellationErrorFromSignal(signal);
    const baseFailureMessage =
      cancellation?.message ?? (error instanceof Error ? error.message : 'Unknown error');
    const containerFailureText = containerStartFailure
      ? `Containers not started on ${containerStartFailure.hostLabel}: ${containerStartFailure.containers.join(', ')} (${containerStartFailure.error})`
      : '';
    const failureMessage =
      containerFailureText && !baseFailureMessage.includes(containerFailureText)
        ? `${baseFailureMessage}; ${containerFailureText}`
        : baseFailureMessage;
    const interruptDetail =
      cancellation && error instanceof Error && error.message !== baseFailureMessage
        ? `--- interrupted ---\n${error.message}`
        : '';
    // Keep the transfer mode in the failure log too (the tail is what survives
    // the cap); the column is set independently in updateBackupHistoryFailure.
    const transferLog = transferMode
      ? transferModeSummary(transferMode, transferModeReason ?? undefined)
      : '';
    // On-failure commands undo pre-backup work. An operator cancel runs them
    // only when this run really started its pre-backup commands (with
    // LB_STATUS=cancelled), on a fresh session and without the aborted run
    // signal; a time limit or failure runs them as before. Never throws, and
    // its short budget cannot delay the failure write/webhook.
    const userCancelled = cancellation?.reason === 'user';
    const runOnFailure = !userCancelled || preBackupStarted;
    const onFailureLog = !runOnFailure
      ? ''
      : await runConfiguredLifecycleHook({
          config,
          kind: 'onFailure',
          historyId,
          status: userCancelled ? 'cancelled' : 'failed',
          artifactPath: landed ? artifactPath : '',
          errorMessage: failureMessage,
          sourceSsh: userCancelled ? null : sourceSsh,
          connectOptions: { onRetry: onSshConnectRetry },
        });
    const failureLog = [
      linkedCopyLogHeader,
      preBackupLog,
      diskSpaceLog,
      bandwidthLog,
      sshConnectLog.join('\n'),
      transferLog,
      containerLogs.join('\n'),
      cancellation?.message ?? '',
      interruptDetail,
      cleanupLog,
      onFailureLog,
    ]
      .filter(Boolean)
      .join('\n\n');
    liveLog(failureMessage);
    await updateBackupHistoryFailure(historyId, failureMessage, {
      ...(failureLog ? { logOutput: failureLog } : {}),
      configId: config.id,
      backupName: config.name,
      transferMode,
      transferModeReason,
      // An operator stopping a run is deliberate: no failure webhook. A time
      // limit is a real failure and still notifies.
      notify: cancellation?.reason !== 'user',
    });
    if (containerStartFailure) {
      sendContainersNotStartedAlert(containerStartFailure);
    }
    if (config.destinationKind === 'peer' && config.enableDedup) {
      try {
        const { cleanupPeerRunObjectsForHistory } = await import(
          './dedup-peer-cleanup'
        );
        await cleanupPeerRunObjectsForHistory(historyId);
      } catch (cleanupError) {
        console.warn(
          `Failed to clean up objects of failed deduplicated peer run ${historyId}:`,
          cleanupError
        );
      }
    }
    throw cancellation ?? error;
  } finally {
    if (runControl.owned) {
      runControl.finish();
    }
    for (const p of encryptTmpPaths) {
      await fs.rm(p, { recursive: true, force: true }).catch(() => {});
    }
    await cleanupIdentity?.();
    await cleanupDestIdentity?.();
    sourceSsh?.dispose();
    destSsh?.dispose();
  }
}

export type LinkedCopyParentRun = {
  parentConfig: BackupConfigWithEndpoints;
  /** The parent run's restore snapshot (its source), when it has one. */
  parentSnapshot: RestoreConfigSnapshot | null;
  parentRun: {
    id: string;
    artifactPath: string;
    artifactSha256?: string | null;
    /** Parent run's packed archive bytes (sizes the copy's disk preflight). */
    totalSize?: number | null;
    /** Parent run's stored artifact bytes (ciphertext, or manifest + new packs). */
    artifactSize?: number | null;
  };
};

/**
 * Where the parent run landed its artifact. Run-scoped: the artifact path is
 * from that run, so the snapshot (captured at run start) wins over a parent
 * config that may have been edited since; the live config is the fallback for
 * legacy runs without a snapshot.
 */
export type LinkedCopyParentDestination = {
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  destinationServerId: string | null;
  destinationS3ProfileId: string | null;
  destinationPeerId: string | null;
};

type LinkedCopyParentEndpoints = {
  destinationServer: ServerRow | null;
  destinationS3Profile: S3ProfileRow | null;
  destinationPeer: PeerRow | null;
};

export function linkedCopyParentDestination(
  parent: LinkedCopyParentRun
): LinkedCopyParentDestination {
  const snapshot = parent.parentSnapshot;
  return {
    destinationKind: (snapshot?.destinationKind ??
      parent.parentConfig.destinationKind ??
      'local') as LinkedCopyParentDestination['destinationKind'],
    destinationServerId: snapshot
      ? snapshot.destinationServerId
      : parent.parentConfig.destinationServerId ?? null,
    destinationS3ProfileId: snapshot
      ? snapshot.destinationS3ProfileId
      : parent.parentConfig.destinationS3ProfileId ?? null,
    destinationPeerId: snapshot
      ? snapshot.destinationPeerId
      : parent.parentConfig.destinationPeerId ?? null,
  };
}

async function loadLinkedCopyParentEndpoints(
  parent: BackupConfigWithEndpoints,
  destination: LinkedCopyParentDestination
): Promise<LinkedCopyParentEndpoints> {
  const sameId = (a: string | null | undefined, b: string | null | undefined) =>
    (a ?? null) === (b ?? null);
  const destinationServer =
    destination.destinationKind !== 'server' || !destination.destinationServerId
      ? null
      : sameId(destination.destinationServerId, parent.destinationServerId)
        ? parent.destinationServer ?? null
        : (await db.query.servers.findFirst({
            where: eq(servers.id, destination.destinationServerId),
          })) ?? null;
  const destinationS3Profile =
    destination.destinationKind !== 's3' || !destination.destinationS3ProfileId
      ? null
      : sameId(destination.destinationS3ProfileId, parent.destinationS3ProfileId)
        ? parent.destinationS3Profile ?? null
        : (await db.query.s3Profiles.findFirst({
            where: eq(s3Profiles.id, destination.destinationS3ProfileId),
          })) ?? null;
  const destinationPeer =
    destination.destinationKind !== 'peer' || !destination.destinationPeerId
      ? null
      : sameId(destination.destinationPeerId, parent.destinationPeerId)
        ? parent.destinationPeer ?? null
        : (await db.query.peers.findFirst({
            where: eq(peers.id, destination.destinationPeerId),
          })) ?? null;
  return { destinationServer, destinationS3Profile, destinationPeer };
}

/**
 * Execute a linked copy run: land the parent run's output at the copy's
 * destination with the copy's encryption/versioning/retention.
 *
 * Path parents become a normal path transfer whose source is the parent's
 * destination tree (so rsync/push/pull and server↔server direct/relay keep
 * working), unless the parent packed the tree into a single encrypted archive —
 * that lands like any other archive. Archive parents (volume, database, Git
 * mirror) are pulled to this host, verified/decrypted with the restore helpers,
 * then re-landed. Instance parents are rejected (their passphrase-wrapped
 * archives are not age-vault encrypted).
 *
 * The history row was created by the runner with the merged restore snapshot.
 */
export async function executeLinkedCopy(
  copyConfig: BackupConfigWithEndpoints,
  historyId: string,
  parent: LinkedCopyParentRun
): Promise<void> {
  // The copy registers itself; a path transfer delegated to executeBackup
  // reuses this registration, so cancelling the copy kills the delegated run.
  const runControl = acquireRunControl(historyId, {
    timeoutMinutes: copyConfig.runTimeoutMinutes ?? null,
  });
  const signal = runControl.signal;
  try {
    await executeLinkedCopyWithSignal(copyConfig, historyId, parent, signal);
  } finally {
    if (runControl.owned) runControl.finish();
  }
}

async function executeLinkedCopyWithSignal(
  copyConfig: BackupConfigWithEndpoints,
  historyId: string,
  parent: LinkedCopyParentRun,
  signal: AbortSignal
): Promise<void> {
  const parentDestination = linkedCopyParentDestination(parent);
  const parentSourceType =
    parent.parentSnapshot?.sourceType ?? parent.parentConfig.sourceType ?? 'path';
  const inheritedPreserveMetadata = Boolean(
    parent.parentSnapshot?.preserveMetadata ??
      parent.parentConfig.preserveMetadata
  );
  const linkInfo: LinkedCopyLogInfo = {
    parentConfigId: parent.parentConfig.id,
    parentName: parent.parentConfig.name,
    parentHistoryId: parent.parentRun.id,
    parentArtifactPath: parent.parentRun.artifactPath,
    parentSourcePath:
      parent.parentSnapshot?.sourcePath ?? parent.parentConfig.sourcePath,
    parentDestinationPath:
      parent.parentSnapshot?.destinationPath ?? parent.parentConfig.destinationPath,
    parentArtifactSha256: parent.parentRun.artifactSha256,
  };

  // Instance archives are passphrase-wrapped, not age-vault encrypted: the copy
  // pipeline cannot decrypt them, and landing one on Bro/encrypted destinations
  // would vault-encrypt it (forbidden by the instance-backup invariant).
  // Copies created before this rule are skipped with a visible failed run.
  if (parentSourceType === 'lazybackup_instance') {
    await updateBackupHistoryFailure(historyId, LINKED_COPY_INSTANCE_PARENT_MESSAGE, {
      logOutput: [buildLinkedCopyLogHeader(linkInfo), LINKED_COPY_INSTANCE_PARENT_MESSAGE]
        .filter(Boolean)
        .join('\n\n'),
      configId: copyConfig.id,
      backupName: copyConfig.name,
    });
    return;
  }

  const parentArtifactPath = parent.parentRun.artifactPath;
  const parentArtifactIsArchive =
    parentSourceType === 'path' &&
    (Boolean(parent.parentSnapshot?.enableEncryption) ||
      isChunkManifestArtifactPath(
        parentArtifactPath,
        parent.parentSnapshot?.enableDedup
      ) ||
      looksLikePathArchiveName(parentArtifactPath));

  if (
    parentSourceType === 'path' &&
    parentDestination.destinationKind !== 'peer' &&
    !parentArtifactIsArchive
  ) {
    const source = deriveLinkedCopySource(
      {
        destinationKind: parentDestination.destinationKind,
        destinationServerId: parentDestination.destinationServerId,
        destinationS3ProfileId: parentDestination.destinationS3ProfileId,
      },
      parentArtifactPath
    );
    const endpoints = await loadLinkedCopyParentEndpoints(
      parent.parentConfig,
      parentDestination
    );
    // The copy row's source fields are placeholders; the transfer config swaps
    // in the parent's destination tree as the From endpoint.
    const copyPreserveMetadata =
      inheritedPreserveMetadata &&
      preserveMetadataCombinationIssue({
        sourceType: 'path',
        sourceKind: source.sourceKind,
        destinationKind: copyConfig.destinationKind,
        enableDedup: Boolean(copyConfig.enableDedup),
        enableEncryption:
          Boolean(copyConfig.enableEncryption) || copyConfig.destinationKind === 'peer',
      }) === null;
    // A non-versioned parent folder can still hold its older versions.
    const olderParentRuns = await otherRunExcludes({
      config: {
        ...parentDestination,
        id: parent.parentConfig.id,
        destinationPath:
          parent.parentSnapshot?.destinationPath ?? parent.parentConfig.destinationPath,
      },
      historyId: parent.parentRun.id,
      artifactPath: parentArtifactPath,
    });
    const transferConfig: BackupConfigWithEndpoints = {
      ...copyConfig,
      preserveMetadata: copyPreserveMetadata,
      sourceKind: source.sourceKind,
      serverId: source.sourceKind === 'server' ? source.serverId : null,
      server: source.sourceKind === 'server' ? endpoints.destinationServer : null,
      sourceS3ProfileId:
        source.sourceKind === 's3' ? source.sourceS3ProfileId : null,
      sourceS3Profile:
        source.sourceKind === 's3' ? endpoints.destinationS3Profile : null,
      sourceGitRepoId: null,
      sourceGitRepo: null,
      sourceType: 'path',
      // The parent stored one file in its folder: copy that file, so an archive
      // copy describes it like the parent's source. (S3 keeps the prefix.)
      sourcePath:
        parent.parentSnapshot?.sourceIsFile && source.sourceKind !== 's3'
          ? singleFileInTree(source.sourcePath, parent.parentSnapshot.sourcePath)
          : source.sourcePath,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      excludePatterns: olderParentRuns.patterns.length > 0 ? olderParentRuns.patterns.join('\n') : null,
      // The copy re-lands the parent's destination tree; never re-apply the
      // parent's source selection to it.
      includePaths: null,
      deleteExtraneous: false,
      stopContainers: null,
      stopVolumeContainers: false,
      linkedCopy: linkInfo,
    };
    await executeBackup(transferConfig, historyId);
    return;
  }

  const parentEndpoints = await loadLinkedCopyParentEndpoints(
    parent.parentConfig,
    parentDestination
  );
  await executeLinkedCopyArchive(
    copyConfig,
    historyId,
    parent,
    parentSourceType,
    linkInfo,
    parentDestination,
    parentEndpoints,
    signal
  );
}

async function executeLinkedCopyArchive(
  copyConfig: BackupConfigWithEndpoints,
  historyId: string,
  parent: LinkedCopyParentRun,
  parentSourceType: string,
  linkInfo: LinkedCopyLogInfo,
  parentDestination: LinkedCopyParentDestination,
  parentEndpoints: LinkedCopyParentEndpoints,
  signal: AbortSignal
): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new Error('Not in Node.js environment');
  }

  const destinationKind = (copyConfig.destinationKind || 'local') as
    | 'local'
    | 'server'
    | 's3'
    | 'peer';
  const isPeer = destinationKind === 'peer';
  const useDedup = Boolean(copyConfig.enableDedup);
  const enableEncryption = isPeer ? true : Boolean(copyConfig.enableEncryption);
  const bandwidthLimitKbps = copyConfig.bandwidthLimitKbps ?? null;
  const bandwidthLog =
    bandwidthLimitKbps != null
      ? `Bandwidth limit: ${formatBandwidthLimit(bandwidthLimitKbps)}`
      : '';
  const sshConnectLog: string[] = [];
  const sshConnectOptions: ConnectToServerOptions = {
    signal,
    onRetry: (message) => {
      sshConnectLog.push(message);
    },
  };

  let resolvedTempDir: string | null = null;
  let resolvedInput: ResolvedRestoreArtifactInput | null = null;
  const tempPaths: string[] = [];
  let destSsh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let cleanupDestIdentity: (() => Promise<void>) | undefined;
  let failedVersionCleanup: (() => Promise<void>) | null = null;
  let landed = false;
  /** `Low disk space:` lines (abort cases throw instead). */
  let diskSpaceLog = '';

  try {
    await assertTransferServersHaveKeys({
      sourceType: 'path',
      sourceKind: 'local',
      destinationKind,
      destinationServer: copyConfig.destinationServer,
      enableEncryption,
    });

    // Same disk preflight as executeBackup, sized from the PARENT run: the
    // parent archive is pulled/decrypted into the temp dir unless it is a
    // plain archive on this host, then landed with the copy's settings.
    const diskPreflight = await runDiskSpacePreflight(
      {
        id: copyConfig.id,
        destinationKind,
        destinationPath: copyConfig.destinationPath,
      },
      {
        ...diskPreflightOptions(),
        lastRun: {
          totalSize: parent.parentRun.totalSize ?? null,
          artifactSize: parent.parentRun.artifactSize ?? null,
          artifactPath: parent.parentRun.artifactPath,
        },
        plan: planLinkedCopyArchiveDiskUse({
          parentDestinationKind: parentDestination.destinationKind,
          parentArtifactPath: parent.parentRun.artifactPath,
          parentDedup: parent.parentSnapshot?.enableDedup === true,
          copyDestinationKind: destinationKind,
          copyDedup: useDedup,
          copyEncrypted: enableEncryption,
          dedupArchiveStaging: parseDedupArchiveStaging(process.env[DEDUP_ARCHIVE_STAGING_ENV]),
        }),
      }
    ).catch((): DiskSpacePreflightResult => ({ warning: '', abort: null }));
    if (diskPreflight.abort) throw new Error(diskPreflight.abort);
    diskSpaceLog = diskPreflight.warning;

    // Reuse the restore pipeline: local path as-is, S3 download, SSH pull; verifies
    // artifactSha256 and decrypts `.age` with the vault when the parent encrypted.
    // The endpoint comes from the parent run's snapshot: `artifactPath` is
    // run-scoped, so a parent edited after that run must not redirect the pull.
    const parentResolveOptions = {
      artifactPath: parent.parentRun.artifactPath,
      destinationKind: parentDestination.destinationKind,
      destinationS3Profile: parentEndpoints.destinationS3Profile,
      destinationPeer: parentEndpoints.destinationPeer,
      destinationServer: parentEndpoints.destinationServer,
      expectedSha256: parent.parentRun.artifactSha256,
      historyId: parent.parentRun.id,
      configId: parent.parentConfig.id,
      enableDedup: parent.parentSnapshot?.enableDedup === true,
      signal,
    };
    // Deduplicated parent → deduplicated copy: stream the parent's
    // materialized archive straight into the copy's chunk store (no temp
    // archive). The copy's landing writes its manifest only after the
    // verified stream ended, so one pass is enough. A copy without dedup
    // needs a file for landLocalFileArtifact and keeps staging.
    let localArchivePath: string | null = null;
    let parentStream: RestoreArtifactStreamInput | null = null;
    let archiveName: string;
    if (
      useDedup &&
      isChunkManifestArtifactPath(parent.parentRun.artifactPath, parentResolveOptions.enableDedup)
    ) {
      resolvedInput = await resolveRestoreArtifactInput({
        ...parentResolveOptions,
        purpose: 'linked copy',
        streamPasses: "single pass into the copy's chunk store",
        autoMode: 'stream',
      });
      if (resolvedInput.input.kind === 'file') {
        localArchivePath = resolvedInput.input.path;
        archiveName = path.basename(localArchivePath);
      } else {
        parentStream = resolvedInput.input;
        archiveName = parentStream.label;
      }
    } else {
      const resolved = await resolveLocalRestoreArtifact(parentResolveOptions);
      resolvedTempDir = resolved.tempDir;
      localArchivePath = resolved.localPath;
      archiveName = path.basename(resolved.localPath);
    }

    const timestamp = formatVersionTimestamp(new Date(), await getAppTimezone());
    const prepared = await prepareBackupDestination(copyConfig, timestamp, {
      connectOptions: sshConnectOptions,
      historyId,
    });
    destSsh = prepared.destSsh;
    failedVersionCleanup = prepared.failedVersionCleanup;

    const unchangedSkipEnabled =
      !useDedup &&
      unchangedSkipEligible({
        enableVersioning: copyConfig.enableVersioning,
        enableFileRetention: copyConfig.enableFileRetention,
        destinationKind,
        sourceType: parentSourceType,
      });
    let materialized: Awaited<ReturnType<typeof materializeLocalArtifact>> | null = null;
    let landedArtifact: LandLocalFileArtifactResult;
    let dedupResult: Awaited<ReturnType<typeof landDedupArtifact>> | null = null;
    let archiveEncrypted = false;
    if (useDedup) {
      signal.throwIfAborted();
      let streamedBytes = 0;
      const stream = parentStream;
      const dedup = await landDedupArtifact({
        ...(stream
          ? {
              stream: {
                open: ({ signal: landSignal }: { signal: AbortSignal }) => {
                  const counter = new Transform({
                    transform(chunk: Buffer, _encoding, callback) {
                      streamedBytes += chunk.length;
                      callback(null, chunk);
                    },
                  });
                  // pipeline forwards a materialize error into the landing.
                  streamPipeline(stream.open(landSignal), counter, () => {});
                  return counter;
                },
                bytes: () => streamedBytes,
              },
            }
          : { localFilePath: localArchivePath! }),
        archiveName,
        destinationKind,
        localDestination: prepared.localDestination,
        remoteDestination: prepared.remoteDestination,
        destinationServer: copyConfig.destinationServer,
        destSsh,
        s3DestProfile: prepared.s3DestProfile,
        s3DestinationPrefix: prepared.s3DestinationPrefix,
        configId: copyConfig.id,
        destinationPath: copyConfig.destinationPath,
        destinationPeer: copyConfig.destinationPeer,
        peerPrefix: prepared.peerPrefix || '',
        historyId,
        encrypt: enableEncryption,
        bandwidthLimitKbps,
        signal,
      });
      landedArtifact = dedup;
      dedupResult = dedup;
      archiveEncrypted = enableEncryption;
    } else {
      materialized = await materializeLocalArtifact({
        hashSource: unchangedSkipEnabled,
        enableEncryption,
        archiveName,
        localPath: localArchivePath!,
        historyId,
        signal,
      });
      tempPaths.push(...materialized.tmpPaths);
      archiveEncrypted = materialized.encrypted;

      signal.throwIfAborted();
      landedArtifact = await landLocalFileArtifact({
        localFilePath: materialized.localPath,
        archiveName: materialized.archiveName,
        destinationKind,
        localDestination: prepared.localDestination,
        remoteDestination: prepared.remoteDestination,
        destinationServer: copyConfig.destinationServer,
        destSsh,
        s3DestProfile: prepared.s3DestProfile,
        s3DestinationPrefix: prepared.s3DestinationPrefix,
        destinationPeer: copyConfig.destinationPeer,
        peerPrefix: prepared.peerPrefix || '',
        clearStalePeerDeletes: true,
        bandwidthLimitKbps,
        knownSha256: materialized.artifactSha256,
        unchangedSkip: unchangedSkipEnabled
          ? {
              configId: copyConfig.id,
              historyId,
              encrypted: materialized.encrypted,
              sourceSha256: materialized.sourceSha256,
              versioned: Boolean(copyConfig.enableVersioning),
            }
          : null,
        signal,
      });
    }
    destSsh = landedArtifact.destSsh ?? destSsh;
    if (landedArtifact.cleanupDestIdentity) {
      cleanupDestIdentity = landedArtifact.cleanupDestIdentity;
    }
    landed = true;

    signal.throwIfAborted();
    const retention = await applyDestinationRetention({
      config: copyConfig,
      localDestination: prepared.localDestination,
      remoteDestination: prepared.remoteDestination,
      s3DestProfile: prepared.s3DestProfile,
      s3DestinationPrefix: prepared.s3DestinationPrefix,
      destSsh,
      artifactPath: landedArtifact.artifactPath,
      uploadSkipped: landedArtifact.uploadSkipped,
      dedupHistoryUsed:
        Boolean(copyConfig.enableDedup) || (await configHasDedupHistory(copyConfig.id)),
      historyId,
    });
    destSsh = retention.destSsh;

    const method = `linked-copy-${landedArtifact.usedMethod}${
      archiveEncrypted ? '-age' : ''
    }`;
    let stats: {
      fileCount: number;
      totalSize: number;
      transferredSize: number;
    };
    if (dedupResult) {
      stats = {
        fileCount: 1,
        totalSize: dedupResult.packedSize,
        transferredSize: dedupResult.stats.newStoredBytes,
      };
    } else if (destinationKind === 'local') {
      const size = (await fs.stat(landedArtifact.artifactPath)).size;
      stats = { fileCount: 1, totalSize: size, transferredSize: size };
    } else {
      const parsed = parseArchiveTransferStats(landedArtifact.stdout);
      if (parsed) {
        stats = parsed;
      } else {
        // SSH pushes do not print a "Size: N bytes" line; the staged archive
        // on this host is the same artifact.
        const size = (await fs.stat(materialized!.localPath)).size;
        stats = { fileCount: 1, totalSize: size, transferredSize: size };
      }
    }
    if (landedArtifact.uploadSkipped) {
      stats.transferredSize = 0;
    }

    await updateBackupHistorySuccess(historyId, {
      ...stats,
      logOutput: combineBackupLog(
        buildLinkedCopyLogHeader(linkInfo),
        [
          `Archive: ${materialized?.archiveName ?? archiveName}`,
          resolvedInput?.modeLog ?? '',
          archiveEncrypted ? 'Encryption: age' : '',
          diskSpaceLog,
          bandwidthLog,
          sshConnectLog.join('\n'),
          landedArtifact.stdout,
        ]
          .filter(Boolean)
          .join('\n'),
        method,
        retention.fileRetentionLog,
        ''
      ),
      artifactPath: landedArtifact.artifactPath,
      artifactSha256: landedArtifact.artifactSha256,
      mailboxPending: Boolean(landedArtifact.mailboxPending),
      ...landProvenanceOf(landedArtifact),
    });
  } catch (error) {
    const cleanupLog = landed ? '' : await runFailedVersionCleanup(failedVersionCleanup);
    const cancellation = cancellationErrorFromSignal(signal);
    const failureMessage =
      cancellation?.message ?? (error instanceof Error ? error.message : 'Unknown error');
    const interruptDetail =
      cancellation && error instanceof Error && error.message !== failureMessage
        ? `--- interrupted ---\n${error.message}`
        : '';
    await updateBackupHistoryFailure(historyId, failureMessage, {
      logOutput: [
        buildLinkedCopyLogHeader(linkInfo),
        diskSpaceLog,
        bandwidthLog,
        sshConnectLog.join('\n'),
        cancellation?.message ?? '',
        interruptDetail,
        cleanupLog,
      ]
        .filter(Boolean)
        .join('\n\n'),
      configId: copyConfig.id,
      backupName: copyConfig.name,
      notify: cancellation?.reason !== 'user',
    }).catch((historyError) => {
      console.error('Failed to record linked copy failure:', historyError);
    });
    if (destinationKind === 'peer' && useDedup) {
      try {
        const { cleanupPeerRunObjectsForHistory } = await import(
          './dedup-peer-cleanup'
        );
        await cleanupPeerRunObjectsForHistory(historyId);
      } catch (cleanupError) {
        console.warn(
          `Failed to clean up objects of failed deduplicated peer copy ${historyId}:`,
          cleanupError
        );
      }
    }
    throw cancellation ?? error;
  } finally {
    if (resolvedTempDir) {
      await fs.rm(resolvedTempDir, { recursive: true, force: true }).catch(() => {});
    }
    await resolvedInput?.dispose();
    for (const p of tempPaths) {
      await fs.rm(p, { recursive: true, force: true }).catch(() => {});
    }
    await cleanupDestIdentity?.();
    destSsh?.dispose();
  }
}

/**
 * Ensure a restore artifact is available as a local file (decrypted if `.age`).
 * Downloads from S3, peer, or SSH dest when needed; otherwise verifies local path.
 * Caller must delete returned tempDir if set.
 */
export async function resolveLocalRestoreArtifact(options: {
  artifactPath: string;
  destinationKind?: string | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
  destinationServer?: ServerRow | null;
  /** The run's snapshot enableDedup: a `.chunks.json` artifact is a manifest only when true. */
  enableDedup?: boolean | null;
  /** Plain server tree artifact: keep ACLs/xattrs/hardlinks while pulling it. */
  preserveMetadata?: boolean;
  /** When true (default), decrypt `.age` artifacts with the instance identity */
  decrypt?: boolean;
  expectedSha256?: string | null;
  historyId?: string | null;
  /** Owning backup config (S3/SSH dedup index cache scope). */
  configId?: string | null;
  signal?: AbortSignal;
  /**
   * Mailbox peer: never block 15 minutes. If the object is not staged and the
   * recall is not ready, throw PeerRecallPendingError (HTTP 202).
   */
}): Promise<{ localPath: string; tempDir: string | null }> {
  options.signal?.throwIfAborted();
  const kind = options.destinationKind || 'local';
  let localPath: string;
  let tempDir: string | null = null;

  try {
    if (isChunkManifestArtifactPath(options.artifactPath, options.enableDedup)) {
      // Deduplicated artifact: materialize the manifest's chunks into a plain
      // .gz (or a re-encrypted .age for encrypted downloads). The helper
      // verifies the manifest SHA and the reconstructed content itself.
      const materialized = await materializeDedupArtifact({
        artifactPath: options.artifactPath,
        destinationKind: kind,
        destinationS3Profile: options.destinationS3Profile,
        destinationPeer: options.destinationPeer,
        destinationServer: options.destinationServer,
        expectedSha256: options.expectedSha256 ?? null,
        decrypt: options.decrypt !== false,
        enableDedup: options.enableDedup,
        historyId: options.historyId ?? null,
        configId: options.configId ?? null,
        signal: options.signal,
      });
      return { localPath: materialized.localPath, tempDir: materialized.tempDir };
    }
    if (kind === 'local') {
      await fs.access(options.artifactPath).catch(() => {
        throw restoreRequestError(
          `Backup artifact not found on disk: ${options.artifactPath}`,
          'artifact-missing'
        );
      });
      localPath = options.artifactPath;
    } else if (kind === 's3') {
      if (!options.destinationS3Profile) {
        throw restoreRequestError(
          'Destination S3 profile is missing; cannot download artifact',
          'destination-missing'
        );
      }
      const parsed = parseS3ArtifactPath(options.artifactPath);
      if (!parsed) {
        throw restoreRequestError(
          `Invalid S3 artifact path: ${options.artifactPath}`,
          'artifact-missing'
        );
      }
      const profile = toS3ProfileConfig(options.destinationS3Profile);
      if (parsed.bucket !== profile.bucket) {
        throw restoreRequestError(
          `Artifact bucket ${parsed.bucket} does not match profile bucket ${profile.bucket}`,
          'artifact-missing'
        );
      }
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-restore-'));
      localPath = path.join(tempDir, path.posix.basename(parsed.key));
      try {
        await downloadFile(profile, parsed.key, localPath, {
          signal: options.signal,
        });
      } catch (error) {
        throw mapS3DownloadError(error, options.artifactPath);
      }
    } else if (kind === 'peer') {
      if (!options.destinationPeer) {
        throw restoreRequestError(
          'Destination peer is missing; cannot download artifact',
          'destination-missing'
        );
      }
      const m = options.artifactPath.match(/^peer:\/\/([^/]+)\/(.+)$/);
      if (!m?.[1] || !m[2]) {
        throw restoreRequestError(
          `Invalid peer artifact path: ${options.artifactPath}`,
          'artifact-missing'
        );
      }
      const peerId = m[1];
      const objectKey = m[2];
      const { assertPeerArtifactRestorable } = await import('@/lib/peer/retention');
      await assertPeerArtifactRestorable(options.artifactPath, options.historyId ?? null);
      const peer = options.destinationPeer;
      const revokedError = () =>
        restoreRequestError(
          `Peer "${peer.name}" is ${peer.status}; re-pair before restoring from it`,
          'not-restorable'
        );
      const transport = peer.transport === 'direct' ? 'direct' : 'mailbox';
      const openPeerTemp = async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-restore-'));
        return path.join(tempDir, path.posix.basename(objectKey) || 'artifact');
      };

      if (transport === 'mailbox') {
        const { stagedObjectExists, peerStagingObjectPath } = await import(
          '@/lib/peer/staging'
        );
        if (await stagedObjectExists(peerId, objectKey)) {
          // Staged ciphertext is still on this host — restore works even if the peer
          // was revoked after the backup ran.
          options.signal?.throwIfAborted();
          localPath = await openPeerTemp();
          await fs.copyFile(peerStagingObjectPath(peerId, objectKey), localPath);
        } else {
          // Ask bro to upload back; wait softly (not a critical failure / no webhook)
          const {
            ensureRecall,
            consumeRecallArtifact,
            PeerRecallPendingError,
          } = await import('@/lib/peer/recall');
          const recall = await ensureRecall({
            peerId,
            objectKey,
            historyId: options.historyId ?? null,
          });
          options.signal?.throwIfAborted();
          if (recall.status === 'ready') {
            localPath = await openPeerTemp();
            await consumeRecallArtifact(recall.id, peerId, localPath);
          } else if (peer.status !== 'active') {
            throw revokedError();
          } else {
            throw new PeerRecallPendingError(recall.id);
          }
        }
      } else {
        if (peer.status !== 'active') {
          throw revokedError();
        }
        options.signal?.throwIfAborted();
        localPath = await openPeerTemp();
        await downloadPeerObject(peer, objectKey, localPath, {
          signal: options.signal,
        });
      }
    } else if (kind === 'server') {
      const pulled = await pullServerDestinationArtifact({
        artifactPath: options.artifactPath,
        destinationServer: options.destinationServer,
        preserveMetadata: options.preserveMetadata,
        signal: options.signal,
      });
      localPath = pulled.localPath;
      tempDir = pulled.tempDir;
    } else {
      throw restoreRequestError(
        'Restore is only supported when the backup destination is on the LazyBackup host, S3, a bro peer, or an SSH server with key auth',
        'not-restorable'
      );
    }

    options.signal?.throwIfAborted();
    const localStat = await fs.stat(localPath).catch(() => null);
    if (localStat?.isFile()) {
      options.signal?.throwIfAborted();
      await assertRestoreArtifact(localPath, options.expectedSha256, {
        artifactPath: options.artifactPath,
        strict: kind === 'peer',
        signal: options.signal,
      });
      options.signal?.throwIfAborted();
    }

    if (
      options.decrypt !== false &&
      localStat?.isFile() &&
      isAgeEncryptedPath(localPath)
    ) {
      const identities = await requireDecryptIdentities();
      options.signal?.throwIfAborted();
      const decryptDir =
        tempDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-decrypt-')));
      if (!tempDir) tempDir = decryptDir;
      const outPath = path.join(decryptDir, stripAgeExtension(path.basename(localPath)));
      try {
        await decryptLocalFile(localPath, identities, outPath, {
          signal: options.signal,
        });
      } catch (error) {
        throw mapAgeDecryptError(error, path.basename(options.artifactPath));
      }
      localPath = outPath;
    }

    options.signal?.throwIfAborted();
    return { localPath, tempDir };
  } catch (error) {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export type ResolvedRestoreArtifactInput = {
  input: RestoreArtifactInput;
  /** Temp dir holding a staged/downloaded file (removed by `dispose`). */
  tempDir: string | null;
  /** `Deduplicated …: streaming/staging …` line for deduplicated artifacts. */
  modeLog: string | null;
  /** Release temp files and the chunk-store source; always call in `finally`. */
  dispose: () => Promise<void>;
};

/**
 * Like {@link resolveLocalRestoreArtifact}, but a deduplicated artifact may be
 * streamed from its chunk store instead of staged in `os.tmpdir()` (decided
 * after planning, so no index is read twice; same `DEDUP_ARCHIVE_STAGING`
 * knob as backups). Non-deduplicated artifacts behave exactly as today as a
 * `file` input. `decrypt:false` (download) re-encrypts an encrypted manifest
 * on the fly as `<archive>.age`.
 */
function joinModeLog(...lines: Array<string | null | undefined>): string {
  return lines.filter(Boolean).join('\n');
}

export async function resolveRestoreArtifactInput(
  options: Parameters<typeof resolveLocalRestoreArtifact>[0] & {
    /** Log subject: `restore` (default), `download`, `linked copy`. */
    purpose?: string;
    /** Stream passes named in the log line. */
    streamPasses?: string;
    /**
     * `stream`: in `auto` mode always stream (single-pass consumers whose
     * output only commits after the stream ended cleanly, e.g. a deduplicated
     * linked copy). An explicit `DEDUP_ARCHIVE_STAGING` still wins.
     */
    autoMode?: 'decide' | 'stream';
    /**
     * Temp bytes the staged flow needs (default: the archive, ×2 for an
     * encrypted download). Path restores also extract a tree next to it.
     */
    stageEstimateBytes?: (source: { storedBytes: number; rawSize: number }) => number;
  }
): Promise<ResolvedRestoreArtifactInput> {
  options.signal?.throwIfAborted();
  if (!isChunkManifestArtifactPath(options.artifactPath, options.enableDedup)) {
    const resolved = await resolveLocalRestoreArtifact(options);
    return {
      input: fileRestoreInput(resolved.localPath),
      tempDir: resolved.tempDir,
      modeLog: null,
      dispose: async () => {
        if (resolved.tempDir) {
          await fs.rm(resolved.tempDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  }

  const source = await openDedupArtifactSource({
    artifactPath: options.artifactPath,
    destinationKind: options.destinationKind || 'local',
    destinationS3Profile: options.destinationS3Profile,
    destinationPeer: options.destinationPeer,
    destinationServer: options.destinationServer,
    expectedSha256: options.expectedSha256 ?? null,
    decrypt: options.decrypt !== false,
    enableDedup: options.enableDedup,
    historyId: options.historyId ?? null,
    configId: options.configId ?? null,
    signal: options.signal,
  });
  let handedOff = false;
  const indexCacheLog = source.indexCacheLog;
  try {
    const reencrypt = source.encrypted && options.decrypt === false;
    const tmpDir = os.tmpdir();
    const setting = parseDedupArchiveStaging(process.env[DEDUP_ARCHIVE_STAGING_ENV]);
    const purpose = options.purpose ?? 'restore';
    const streamPasses = options.streamPasses ?? 'verify pass, then restore pass';
    let decision: DedupArchiveModeDecision;
    if (setting === 'auto' && options.autoMode === 'stream') {
      const reason = 'single pass; nothing is committed before the verified stream ended';
      decision = {
        mode: 'stream',
        reason,
        logLine: `Deduplicated ${purpose}: streaming the archive from the chunk store (${streamPasses}; no temporary archive; ${reason})`,
      };
    } else {
      const usage = setting === 'auto' ? await diskSpaceInfo(tmpDir).catch(() => null) : null;
      decision = chooseDedupRestoreMode({
        setting,
        tmpFreeBytes: usage?.freeBytes ?? null,
        // Staging writes the plain archive (plus an `.age` copy for downloads).
        estimateBytes: options.stageEstimateBytes
          ? options.stageEstimateBytes({
              storedBytes: source.storedBytes,
              rawSize: source.rawSize,
            })
          : source.storedBytes * (reencrypt ? 2 : 1),
        tmpDir,
        purpose,
        streamPasses,
      });
    }

    if (decision.mode === 'stage') {
      handedOff = true;
      const staged = await stageDedupArtifactSource(source, {
        artifactPath: options.artifactPath,
        decrypt: options.decrypt,
        signal: options.signal,
      });
      return {
        input: fileRestoreInput(staged.localPath),
        tempDir: staged.tempDir,
        modeLog: joinModeLog(decision.logLine, indexCacheLog),
        dispose: async () => {
          await fs.rm(staged.tempDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    }

    let input: RestoreArtifactStreamInput;
    if (reencrypt) {
      const recipients = await requireEncryptRecipients();
      input = {
        kind: 'stream',
        label: ageEncryptedFileName(source.archiveName),
        size: null,
        rawSize: null,
        open: (signal) =>
          lazyReadable(() => encryptReadableStream(source.open(signal), recipients)),
      };
    } else {
      input = {
        kind: 'stream',
        label: source.archiveName,
        size: source.emittedBytes,
        rawSize: source.rawSize,
        open: (signal) => source.open(signal),
      };
    }
    handedOff = true;
    return {
      input,
      tempDir: null,
      modeLog: joinModeLog(decision.logLine, indexCacheLog),
      dispose: () => source.dispose(),
    };
  } finally {
    if (!handedOff) await source.dispose();
  }
}

/** True when an S3 object key (or local basename) looks like a packed path archive. */
export function looksLikePathArchiveName(name: string): boolean {
  const lower = stripChunkManifestSuffix(name).toLowerCase();
  return (
    lower.endsWith('.tar.gz.age') ||
    lower.endsWith('.tgz.age') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.age')
  );
}

/**
 * Materialize a path-backup tree on this host for restore.
 * Supports local directories, packed/encrypted archives, S3 prefixes or archive objects, and peer blobs.
 */
export async function resolveLocalPathRestoreTree(options: {
  artifactPath: string;
  destinationKind?: string | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
  destinationServer?: ServerRow | null;
  /** The run's snapshot enableDedup: a `.chunks.json` artifact is a manifest only when true. */
  enableDedup?: boolean | null;
  /** Plain path restore: keep ACLs/xattrs/hardlinks while moving the tree. */
  preserveMetadata?: boolean;
  expectedSha256?: string | null;
  historyId?: string | null;
  /** Owning backup config (S3/SSH dedup index cache scope). */
  configId?: string | null;
  signal?: AbortSignal;
}): Promise<{
  treePath: string;
  tempDir: string | null;
  /** Set for a plain S3 tree: its staged modes must not reach the target. */
  s3Tree?: { warnings: string[] };
} & Partial<Pick<ExtractedArchive, 'notes' | 'symlinks'>>> {
  options.signal?.throwIfAborted();
  const kind = options.destinationKind || 'local';
  let tempDir: string | null = null;
  let localPath: string;
  let manifestMaterialized = false;

  try {
    if (isChunkManifestArtifactPath(options.artifactPath, options.enableDedup)) {
      const materialized = await materializeDedupArtifact({
        artifactPath: options.artifactPath,
        destinationKind: kind,
        destinationS3Profile: options.destinationS3Profile,
        destinationPeer: options.destinationPeer,
        destinationServer: options.destinationServer,
        expectedSha256: options.expectedSha256 ?? null,
        decrypt: true,
        enableDedup: options.enableDedup,
        historyId: options.historyId ?? null,
        configId: options.configId ?? null,
        signal: options.signal,
      });
      localPath = materialized.localPath;
      tempDir = materialized.tempDir;
      manifestMaterialized = true;
    } else if (kind === 'local') {
      await fs.access(options.artifactPath).catch(() => {
        throw restoreRequestError(
          `Backup artifact not found on disk: ${options.artifactPath}`,
          'artifact-missing'
        );
      });
      const st = await fs.stat(options.artifactPath);
      if (st.isDirectory()) {
        return { treePath: options.artifactPath, tempDir: null };
      }
      localPath = options.artifactPath;
    } else if (kind === 's3') {
      if (!options.destinationS3Profile) {
        throw restoreRequestError(
          'Destination S3 profile is missing; cannot download path artifact',
          'destination-missing'
        );
      }
      const parsed = parseS3ArtifactPath(options.artifactPath);
      if (!parsed) {
        throw restoreRequestError(
          `Invalid S3 artifact path: ${options.artifactPath}`,
          'artifact-missing'
        );
      }
      const profile = toS3ProfileConfig(options.destinationS3Profile);
      if (parsed.bucket !== profile.bucket) {
        throw restoreRequestError(
          `Artifact bucket ${parsed.bucket} does not match profile bucket ${profile.bucket}`,
          'artifact-missing'
        );
      }
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-restore-'));
      if (looksLikePathArchiveName(parsed.key)) {
        localPath = path.join(tempDir, path.posix.basename(parsed.key));
        try {
          await downloadFile(profile, parsed.key, localPath, {
            signal: options.signal,
          });
        } catch (error) {
          throw mapS3DownloadError(error, options.artifactPath);
        }
      } else {
        const downloaded = await downloadPrefix(profile, parsed.key, tempDir, {
          signal: options.signal,
          tree: { manifestSha256: options.expectedSha256, allowMissing: true },
          restoreModes: true,
        });
        if (downloaded.fileCount === 0) {
          throw restoreRequestError(
            `No objects found under S3 prefix ${options.artifactPath}`,
            'artifact-missing'
          );
        }
        return {
          treePath: downloaded.treePath,
          tempDir,
          s3Tree: { warnings: downloaded.warnings },
        };
      }
    } else if (kind === 'peer' || kind === 'server') {
      const resolved = await resolveLocalRestoreArtifact({
        ...options,
        preserveMetadata: options.preserveMetadata,
        decrypt: false,
      });
      localPath = resolved.localPath;
      tempDir = resolved.tempDir;
    } else {
      throw restoreRequestError(
        'Path restore is only supported when the backup destination is on the LazyBackup host, S3, a bro peer, or an SSH server with key auth',
        'not-restorable'
      );
    }

    if (!manifestMaterialized) {
      options.signal?.throwIfAborted();
      if (options.expectedSha256) {
        const st = await fs.stat(localPath);
        if (st.isFile()) {
          options.signal?.throwIfAborted();
          await assertRestoreArtifact(localPath, options.expectedSha256, {
            artifactPath: options.artifactPath,
            strict: kind === 'peer',
            signal: options.signal,
          });
          options.signal?.throwIfAborted();
        }
      }

      if (isAgeEncryptedPath(localPath)) {
        const identities = await requireDecryptIdentities();
        options.signal?.throwIfAborted();
        const decryptDir =
          tempDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-decrypt-')));
        if (!tempDir) tempDir = decryptDir;
        const outPath = path.join(decryptDir, stripAgeExtension(path.basename(localPath)));
        try {
          await decryptLocalFile(localPath, identities, outPath, {
            signal: options.signal,
          });
        } catch (error) {
          throw mapAgeDecryptError(error, path.basename(options.artifactPath));
        }
        localPath = outPath;
      }
    }

    options.signal?.throwIfAborted();
    const lower = localPath.toLowerCase();
    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      const extracted = await extractTarGzArchive(localPath, options.signal);
      if (tempDir && tempDir !== extracted.tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
      return extracted;
    }

    const st = await fs.stat(localPath);
    if (st.isDirectory()) {
      return { treePath: localPath, tempDir };
    }

    throw restoreRequestError(
      `Path restore expects a directory tree or .tar.gz archive, got: ${localPath}`,
      'artifact-missing'
    );
  } catch (error) {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

async function classifyRestoreArtifactKind(input: {
  artifactPath: string;
  effective: EffectiveRestoreConfig;
  endpoints: RestoreEndpointRows;
  signal?: AbortSignal;
}): Promise<'tree' | 'archive'> {
  const { artifactPath, effective, endpoints, signal } = input;
  if (isChunkManifestArtifactPath(artifactPath, effective.enableDedup)) return 'archive';
  if (effective.sourceType === 'docker_volume' || effective.destinationKind === 'peer') {
    return 'archive';
  }
  if (effective.destinationKind === 's3') {
    const parsed = parseS3ArtifactPath(artifactPath);
    if (!parsed) {
      throw restoreRequestError(`Invalid S3 artifact path: ${artifactPath}`, 'artifact-missing');
    }
    return looksLikePathArchiveName(parsed.key) ? 'archive' : 'tree';
  }
  if (effective.destinationKind === 'local') {
    const st = await fs.lstat(artifactPath).catch(() => null);
    if (!st) {
      throw restoreRequestError(
        `Backup artifact not found on disk: ${artifactPath}`,
        'artifact-missing'
      );
    }
    return st.isDirectory() ? 'tree' : 'archive';
  }
  if (effective.destinationKind === 'server') {
    const server = assertServerDestPullable(endpoints.destinationServer);
    let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
    try {
      ssh = await connectToServer(
        normalizeServer(server),
        signal ? { signal } : undefined
      );
      const kind = await probeRemotePathKind(ssh, artifactPath);
      if (kind === 'missing') {
        throw restoreRequestError(
          `Backup artifact not found on dest server: ${artifactPath}`,
          'artifact-missing'
        );
      }
      return kind === 'dir' ? 'tree' : 'archive';
    } finally {
      if (ssh) await ssh.disposeAsync().catch(() => {});
    }
  }
  return 'archive';
}

function createRestoreArchiveHandleOpener(input: {
  historyId: string;
  configId: string;
  artifactPath: string;
  artifactSha256: string | null;
  effective: EffectiveRestoreConfig;
  endpoints: RestoreEndpointRows;
}): (
  signal?: AbortSignal,
  options?: {
    neededChunkIndices?: readonly number[];
    lazyPeerPacks?: boolean;
  }
) => Promise<ArchiveContentHandle> {
  return async (
    signal?: AbortSignal,
    options: {
      neededChunkIndices?: readonly number[];
      lazyPeerPacks?: boolean;
    } = {}
  ): Promise<ArchiveContentHandle> => {
    if (isChunkManifestArtifactPath(input.artifactPath, input.effective.enableDedup)) {
      const source = await openDedupArtifactSource({
        artifactPath: input.artifactPath,
        destinationKind: input.effective.destinationKind,
        destinationS3Profile: input.endpoints.destinationS3Profile,
        destinationPeer: input.endpoints.destinationPeer,
        destinationServer: input.endpoints.destinationServer,
        expectedSha256: input.artifactSha256,
        decrypt: true,
        enableDedup: input.effective.enableDedup,
        historyId: input.historyId,
        configId: input.configId,
        neededChunkIndices: options.neededChunkIndices,
        lazyPacks: options.lazyPeerPacks,
        signal,
      });
      return {
        kind: 'dedup',
        source,
        cleanup: async () => {
          await source.dispose().catch(() => {});
        },
      };
    }
    const resolved = await resolveLocalRestoreArtifact({
      artifactPath: input.artifactPath,
      destinationKind: input.effective.destinationKind,
      destinationS3Profile: input.endpoints.destinationS3Profile,
      destinationPeer: input.endpoints.destinationPeer,
      destinationServer: input.endpoints.destinationServer,
      enableDedup: input.effective.enableDedup,
      expectedSha256: input.artifactSha256,
      historyId: input.historyId,
      configId: input.configId,
      decrypt: true,
      signal,
    });
    return {
      kind: 'file',
      localPath: resolved.localPath,
      tempDir: resolved.tempDir,
      cleanup: async () => {
        if (resolved.tempDir) {
          await fs.rm(resolved.tempDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  };
}

async function openRestoreTreeLocation(input: {
  artifactPath: string;
  artifactSha256: string | null;
  effective: EffectiveRestoreConfig;
  endpoints: RestoreEndpointRows;
  signal?: AbortSignal;
}): Promise<{ loc: TreeLocation; cleanup: () => Promise<void> }> {
  const { artifactPath, effective, endpoints, signal } = input;
  if (effective.destinationKind === 'local') {
    return {
      loc: { kind: 'local', root: path.resolve(artifactPath) },
      cleanup: async () => {},
    };
  }
  if (effective.destinationKind === 's3') {
    if (!endpoints.destinationS3Profile) {
      throw restoreRequestError(
        'Destination S3 profile is missing; cannot read the artifact',
        'destination-missing'
      );
    }
    const parsed = parseS3ArtifactPath(artifactPath);
    if (!parsed) {
      throw restoreRequestError(`Invalid S3 artifact path: ${artifactPath}`, 'artifact-missing');
    }
    return {
      loc: await openS3TreeLocation({
        profile: toS3ProfileConfig(endpoints.destinationS3Profile),
        bucket: parsed.bucket,
        prefix: normalizeS3Prefix(parsed.key),
        manifestSha256: input.artifactSha256,
        signal,
      }),
      cleanup: async () => {},
    };
  }
  const server = assertServerDestPullable(endpoints.destinationServer);
  const serverConfig = normalizeServer(server);
  let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  try {
    ssh = await connectToServer(serverConfig, signal ? { signal } : undefined);
    const privateKey = await resolvePrivateKeyForServer(serverConfig);
    const identity = await writeTemporarySshIdentityFile(privateKey);
    cleanupIdentity = identity.cleanup;
    const session = ssh;
    const target: SshCommandTarget = {
      username: serverConfig.username,
      host: serverConfig.host,
      port: serverConfig.port,
      identityKeyPath: identity.path,
    };
    return {
      loc: { kind: 'ssh', root: artifactPath, ssh: session, target },
      cleanup: async () => {
        await cleanupIdentity?.().catch(() => {});
        await session.disposeAsync().catch(() => {});
      },
    };
  } catch (error) {
    await cleanupIdentity?.().catch(() => {});
    if (ssh) await ssh.disposeAsync().catch(() => {});
    throw error;
  }
}

function selectiveCandidateRootName(
  effective: EffectiveRestoreConfig,
  config: BackupConfigWithEndpoints
): string | null {
  if (effective.sourceType !== 'path') return null;
  return stableArchiveRootName(effective.sourcePath, slugifyArchiveBase(config.name || 'backup'));
}

async function stageSelectiveArchive(
  input: {
    historyId: string;
    configId: string;
    artifactPath: string;
    artifactSha256: string | null;
    effective: EffectiveRestoreConfig;
    endpoints: RestoreEndpointRows;
    candidateRootName: string | null;
    selection: string[];
    mode: 'path' | 'volume';
    signal?: AbortSignal;
    liveLog: (text: string) => void;
  }
): Promise<SelectionStageResult> {
  const params: BuildIndexParams = {
    historyId: input.historyId,
    artifactPath: input.artifactPath,
    artifactSha256: input.artifactSha256,
    sourceType: input.effective.sourceType as 'path' | 'docker_volume',
    candidateRootName: input.candidateRootName,
    signal: input.signal,
  };
  const opener = createRestoreArchiveHandleOpener({
    historyId: input.historyId,
    configId: input.configId,
    artifactPath: input.artifactPath,
    artifactSha256: input.artifactSha256,
    effective: input.effective,
    endpoints: input.endpoints,
  });
  input.liveLog('Preparing the archive index for selective restore…');
  return stageArchiveSelectionWithHandle(params, opener, input.selection, input.mode);
}

function defaultCreatedTargetMode(): number {
  return 0o777 & ~process.umask();
}

async function assertLocalTreeRsyncMetadata(preserveMetadata: boolean): Promise<void> {
  if (preserveMetadata) await assertLocalRsyncMetadataSupport();
}

async function assertRemoteTreeRsyncMetadata(
  ssh: Awaited<ReturnType<typeof connectToServer>>,
  label: string,
  preserveMetadata: boolean
): Promise<void> {
  if (!preserveMetadata) return;
  const { rsyncAvailable, restrictedShell } = await getBackupTransportCapabilities(ssh);
  assertNotRestrictedShell(restrictedShell);
  if (!rsyncAvailable) throw rsyncMetadataMissingRsyncError(label);
  await assertLocalRsyncMetadataSupport();
  await assertRemoteRsyncMetadataSupport(ssh, label);
}

function pathSelectionFilteredInput(
  staged: SelectionStageResult,
  label: string
): RestoreArtifactStreamInput {
  return {
    kind: 'stream',
    label,
    size: null,
    rawSize: null,
    open: () => createReadStream(staged.tarGzPath),
  };
}

async function restorePathSelectionUnlocked(input: {
  historyId: string;
  historyEntry: {
    id: string;
    configId: string;
    artifactPath: string | null;
    artifactSha256?: string | null;
  };
  config: BackupConfigWithEndpoints;
  effective: EffectiveRestoreConfig;
  endpoints: RestoreEndpointRows;
  host: ResolvedRestoreHost;
  targetPath: string;
  remoteTargetPath: string | null;
  options: RestoreTargetOptions;
  liveLog: (text: string) => void;
  livePhase: (phase: string) => void;
}): Promise<{ log: string; targetPath: string }> {
  const {
    historyEntry,
    config,
    effective,
    endpoints,
    host,
    targetPath,
    remoteTargetPath,
    options,
    liveLog,
    livePhase,
  } = input;
  const signal = options.signal;
  signal?.throwIfAborted();
  const selection = normalizeSelectionPaths(options.includePaths);
  const preserveMetadata = Boolean(effective.preserveMetadata);
  const artifactPath = historyEntry.artifactPath!;
  const artifactSha256 = historyEntry.artifactSha256 ?? null;
  livePhase('resolving artifact');
  liveLog(`Resolving restore artifact for path ${targetPath}…`);
  const kind = await classifyRestoreArtifactKind({
    artifactPath,
    effective,
    endpoints,
    signal,
  });
  const transferLines: string[] = [];

  if (kind === 'tree') {
    const { loc, cleanup } = await openRestoreTreeLocation({
      artifactPath,
      artifactSha256,
      effective,
      endpoints,
      signal,
    });
    let tempDir: string | null = null;
    try {
      await validateTreeSelection(loc, selection, signal);
      const rsyncSelection = await expandRootTreeSelection(loc, selection, signal);
      const preserveDirPaths = implicitParentSelectionPaths(rsyncSelection);
      if (host.kind === 's3') {
        if (!endpoints.sourceS3Profile) {
          throw restoreRequestError(
            'Source S3 profile is missing; cannot restore path backup',
            'destination-missing'
          );
        }
        if (loc.kind !== 's3') {
          throw restoreRequestError(
            'S3 source restore requires an S3 backup tree',
            'not-restorable'
          );
        }
        const targetProfile = normalizeS3ProfileFields(
          toS3ProfileConfig(endpoints.sourceS3Profile)
        );
        const targetPrefix = normalizeS3Prefix(targetPath);
        livePhase('restoring path');
        liveLog(`Restoring selected paths to s3://${targetProfile.bucket}/${targetPrefix}…`);
        const copied = await copyS3TreeSelection({
          source: loc,
          targetProfile,
          targetBucket: targetProfile.bucket,
          targetPrefix,
          selection,
          signal,
        });
        transferLines.push(
          `S3 restore: ${loc.bucket}/${loc.prefix} → ${formatS3ArtifactPath(targetProfile.bucket, targetPrefix)}`,
          `Files: ${copied.files}`,
          `Total size: ${copied.bytes} bytes`
        );
      } else if (host.kind === 'local') {
        const dest = assertRestorableLocalTarget(targetPath, {
          protectedPaths: [
            effective.destinationKind === 'local' ? effective.destinationPath : null,
          ],
        });
        livePhase('restoring path');
        liveLog(`Restoring selected paths to ${dest}…`);
        if (loc.kind === 'local') {
          await assertLocalTreeRsyncMetadata(preserveMetadata);
          await fs.mkdir(dest, { recursive: true });
          const dirSnap = await captureLocalExistingDirMetadata(dest, preserveDirPaths);
          let copied: { stdout: string; stderr: string };
          try {
            copied = await runRsyncSelected({
              sourcePath: loc.root,
              destinationPath: dest,
              paths: rsyncSelection,
              preserveMetadata,
              signal,
            });
          } finally {
            await restoreLocalExistingDirMetadata(dirSnap);
          }
          transferLines.push(
            `Local restore: ${loc.root} → ${dest}`,
            copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
            copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
          );
        } else if (loc.kind === 'ssh') {
          const sourceLabel = `source server ${
            endpoints.destinationServer?.name?.trim() || loc.target.host
          }`;
          await assertRemoteTreeRsyncMetadata(loc.ssh, sourceLabel, preserveMetadata);
          await fs.mkdir(dest, { recursive: true });
          const rsh = await sshRshForIdentity(loc.target.port, loc.target.identityKeyPath);
          const remoteSource = await localRsyncOperand(loc.target, loc.root);
          const dirSnap = await captureLocalExistingDirMetadata(dest, preserveDirPaths);
          let copied: { stdout: string; stderr: string };
          try {
            copied = await runRsyncSelected({
              sourcePath: remoteSource,
              destinationPath: dest,
              paths: rsyncSelection,
              rsh,
              preserveMetadata,
              signal,
            });
          } finally {
            await restoreLocalExistingDirMetadata(dirSnap);
          }
          transferLines.push(
            `Remote restore: ${loc.target.host}:${loc.root} → ${dest}`,
            copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
            copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
          );
        } else {
          await assertLocalTreeRsyncMetadata(preserveMetadata);
          await fs.mkdir(dest, { recursive: true });
          tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tree-s3-'));
          const downloaded = await downloadS3TreeSelection({
            source: loc,
            selection,
            destDir: tempDir,
            signal,
          });
          const dirSnap = await captureLocalExistingDirMetadata(dest, preserveDirPaths);
          let copied: { stdout: string; stderr: string };
          try {
            copied = await runRsyncSelected({
              sourcePath: tempDir,
              destinationPath: dest,
              paths: rsyncSelection,
              preserveMetadata,
              extraFlags: S3_TREE_RESTORE_RSYNC_FLAGS,
              signal,
            });
          } finally {
            await restoreLocalExistingDirMetadata(dirSnap);
          }
          transferLines.push(
            S3_TREE_RESTORE_NOTE,
            `S3 restore: s3://${loc.bucket}/${loc.prefix} → ${dest}`,
            `Files: ${downloaded.files}`,
            `Total size: ${downloaded.bytes} bytes`,
            copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
            copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
          );
        }
      } else if (host.kind === 'server') {
        const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
        const serverConfig = normalizeServer(targetServer);
        const serverTargetPath = remoteTargetPath ?? targetPath;
        let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
        let cleanupIdentity: (() => Promise<void>) | undefined;
        try {
          livePhase('connecting to target host');
          ssh = await connectToServer(serverConfig, signal ? { signal } : undefined);
          const privateKey = await resolvePrivateKeyForServer(serverConfig);
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          livePhase('restoring path');
          liveLog(`Restoring selected paths to ${targetServer.name}:${serverTargetPath}…`);
          const targetLabel = `destination server ${
            targetServer.name?.trim() || targetServer.host
          }`;
          if (loc.kind === 'local') {
            await assertRemoteTreeRsyncMetadata(ssh, targetLabel, preserveMetadata);
            await ensureRemoteDirectory(ssh, serverTargetPath);
            const rsh = await sshRshForIdentity(serverConfig.port, keyPath);
            const remoteDest = await localRsyncOperand(serverConfig, serverTargetPath);
            const dirSnap = await captureRemoteExistingDirMetadata(
              ssh,
              serverTargetPath,
              preserveDirPaths,
              signal
            ).catch(() => []);
            let copied: { stdout: string; stderr: string };
            try {
              copied = await runRsyncSelected({
                sourcePath: loc.root,
                destinationPath: remoteDest,
                paths: rsyncSelection,
                rsh,
                preserveMetadata,
                signal,
              });
            } finally {
              if (dirSnap.length > 0) {
                await restoreRemoteExistingDirMetadata(ssh, dirSnap).catch(() => {});
              }
            }
            transferLines.push(
              `Remote restore: ${loc.root} → ${serverConfig.host}:${serverTargetPath}`,
              `Host: ${targetServer.name}`,
              copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
              copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
            );
          } else {
            await assertRemoteTreeRsyncMetadata(ssh, targetLabel, preserveMetadata);
            tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tree-select-'));
            if (loc.kind === 'ssh') {
              const sourceLabel = `source server ${
                endpoints.destinationServer?.name?.trim() || loc.target.host
              }`;
              await assertRemoteTreeRsyncMetadata(loc.ssh, sourceLabel, preserveMetadata);
              const rsh = await sshRshForIdentity(loc.target.port, loc.target.identityKeyPath);
              const remoteSource = await localRsyncOperand(loc.target, loc.root);
              await runRsyncSelected({
                sourcePath: remoteSource,
                destinationPath: tempDir,
                paths: rsyncSelection,
                rsh,
                preserveMetadata,
                signal,
              });
            } else {
              await downloadS3TreeSelection({
                source: loc,
                selection,
                destDir: tempDir,
                signal,
              });
            }
            // Relay: the second leg applies the SAME selection list from the
            // staging directory, never copying the staging root's metadata.
            await ensureRemoteDirectory(ssh, serverTargetPath);
            const rshTarget = await sshRshForIdentity(serverConfig.port, keyPath);
            const remoteDest = await localRsyncOperand(serverConfig, serverTargetPath);
            const dirSnap = await captureRemoteExistingDirMetadata(
              ssh,
              serverTargetPath,
              preserveDirPaths,
              signal
            ).catch(() => []);
            let copied: { stdout: string; stderr: string };
            try {
              copied = await runRsyncSelected({
                sourcePath: tempDir,
                destinationPath: remoteDest,
                paths: rsyncSelection,
                rsh: rshTarget,
                preserveMetadata,
                extraFlags: loc.kind === 's3' ? S3_TREE_RESTORE_RSYNC_FLAGS : undefined,
                signal,
              });
            } finally {
              if (dirSnap.length > 0) {
                await restoreRemoteExistingDirMetadata(ssh, dirSnap).catch(() => {});
              }
            }
            transferLines.push(
              `Remote restore: selected paths → ${targetServer.host}:${serverTargetPath}`,
              `Host: ${targetServer.name}`,
              copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
              copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
            );
          }
        } finally {
          await cleanupIdentity?.();
          ssh?.dispose();
        }
      } else {
        throw restoreRequestError(
          `Unsupported restore host kind: ${host.kind}`,
          'not-restorable'
        );
      }
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
      await cleanup().catch(() => {});
    }
  } else {
    const candidateRootName = selectiveCandidateRootName(effective, config);
    const staged = await stageSelectiveArchive({
      historyId: historyEntry.id,
      configId: historyEntry.configId,
      artifactPath,
      artifactSha256,
      effective,
      endpoints,
      candidateRootName,
      selection,
      mode: 'path',
      signal,
      liveLog,
    });
    try {
      const stagedWarnings = staged.warnings.map((warning) => `Warning: ${warning}`);
      for (const line of stagedWarnings) liveLog(line);
      transferLines.push(...stagedWarnings);
      liveLog(
        `Selective restore: ${selection.length} requested path(s), ${staged.files} file(s), ${staged.bytes} bytes prepared`
      );
      const filteredInput = pathSelectionFilteredInput(
        staged,
        `${slugifyArchiveBase(config.name || 'backup')}-selection.tar.gz`
      );
      livePhase('checking archive');
      liveLog('Checking the selected archive (full pass before anything is written)…');
      const rawScan = await scanPathRestoreArchive(filteredInput.open(signal), {
        allowExternalSymlinks: true,
        signal,
      });
      const scan = { ...rawScan, layout: { kind: 'flat' as const }, rootMode: null };
      signal?.throwIfAborted();
      const newTargetMode = defaultCreatedTargetMode();
      if (host.kind === 'local') {
        const dest = assertRestorableLocalTarget(targetPath, {
          protectedPaths: [
            effective.destinationKind === 'local' ? effective.destinationPath : null,
          ],
        });
        livePhase('restoring path');
        liveLog(`Restoring selected paths to ${dest}…`);
        const restored = await restorePathStreamLocal({
          input: filteredInput,
          scan,
          target: dest,
          signal,
          newTargetDefaultMode: newTargetMode,
          preserveExistingDirPaths: implicitParentSelectionPaths(selection),
          runTar: (o) =>
            restoreTransportDeps.streamFileToCommandInput({ ...o, label: 'tar extract' }),
        });
        transferLines.push(
          `Local restore: selected paths → ${dest}`,
          ...restored.lines
        );
      } else if (host.kind === 'server') {
        const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
        const serverConfig = normalizeServer(targetServer);
        const serverTargetPath = remoteTargetPath ?? targetPath;
        let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
        let cleanupIdentity: (() => Promise<void>) | undefined;
        try {
          livePhase('connecting to target host');
          ssh = await connectToServer(serverConfig, signal ? { signal } : undefined);
          const privateKey = await resolvePrivateKeyForServer(serverConfig);
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          livePhase('restoring path');
          liveLog(`Restoring selected paths to ${targetServer.name}:${serverTargetPath}…`);
          const restored = await restorePathStreamRemote({
            ssh,
            target: {
              username: targetServer.username,
              host: targetServer.host,
              port: targetServer.port,
              identityKeyPath: keyPath,
            },
            targetLabel: `${targetServer.host}:${serverTargetPath}`,
            targetPath: serverTargetPath,
            input: filteredInput,
            scan,
            signal,
            newTargetDefaultMode: newTargetMode,
            preserveExistingDirPaths: implicitParentSelectionPaths(selection),
            streamToRemote: (o) => restoreTransportDeps.streamFileToRemoteCommand(o),
          });
          signal?.throwIfAborted();
          transferLines.push(
            `Host: ${targetServer.name}`,
            ...restored.lines
          );
        } finally {
          await cleanupIdentity?.();
          ssh?.dispose();
        }
      } else if (host.kind === 's3') {
        if (!endpoints.sourceS3Profile) {
          throw restoreRequestError(
            'Source S3 profile is missing; cannot restore path backup',
            'destination-missing'
          );
        }
        const profile = normalizeS3ProfileFields(
          toS3ProfileConfig(endpoints.sourceS3Profile)
        );
        const prefix = normalizeS3Prefix(targetPath);
        livePhase('restoring path');
        liveLog(`Restoring selected paths to s3://${profile.bucket}/${prefix}…`);
        const restored = await withS3Client(profile, (client) =>
          restorePathStreamS3({
            input: filteredInput,
            scan,
            bucket: profile.bucket,
            targetPath,
            sink: createS3RestoreSink(client, profile.bucket, signal),
            signal,
          })
        );
        signal?.throwIfAborted();
        transferLines.push(
          `S3 restore: selected paths → ${formatS3ArtifactPath(profile.bucket, prefix)}`,
          ...restored.lines
        );
      } else {
        throw restoreRequestError(
          `Unsupported restore host kind: ${host.kind}`,
          'not-restorable'
        );
      }
    } finally {
      await fs.rm(staged.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const log = [
    LOG_SECTION.restore,
    '',
    `Selective restore: ${selection.length} path(s)`,
    `Restore host: ${host.kind}`,
    `Target path: ${targetPath}`,
    `Artifact: ${artifactPath}`,
    ...transferLines,
    'Restore completed successfully.',
  ]
    .filter(Boolean)
    .join('\n');
  liveLog(log);
  return { log, targetPath };
}

export type RestoreTargetOptions = {
  confirm?: boolean;
  allowRetarget?: boolean;
  volumeName?: string;
  databaseName?: string;
  /** Database connection on the target (Postgres/MySQL/MariaDB only). */
  databaseTarget?: RestoreDatabaseTarget;
  /** Create the target database if it does not exist (after pass 1 verified the dump). */
  createDatabase?: boolean;
  /** Absolute or ~ path on local / remote source for path restores */
  targetPath?: string;
  /** Selective restore: relative paths (files or folders) to restore instead of the whole backup. */
  includePaths?: string[];
  /** Restore onto this server instead of the original source (or onto SSH from a local source). */
  targetServerId?: string | null;
  /** Abort the restore (run cancelled). Threaded into child processes/transfers. */
  signal?: AbortSignal;
  /** Live log sink used by the restore job (also receives the final log). */
  onLog?: (text: string) => void;
  /** Current phase label for live progress. */
  onPhase?: (phase: string) => void;
  /** Internal: caller already holds the restore concurrency lock. */
  skipRestoreLock?: boolean;
};

function resolveRestoreTarget(
  configured: string,
  requested: string | undefined,
  options: RestoreTargetOptions | undefined,
  kind: 'volume' | 'database' | 'path'
): string {
  if (!options?.confirm) {
    throw restoreRequestError(
      'Refusing to restore: pass confirm=true to proceed',
      'target-refused'
    );
  }
  const target = requested?.trim() || configured;
  if (requested?.trim() && requested.trim() !== configured && !options.allowRetarget) {
    throw restoreRequestError(
      `Refusing to restore to a different ${kind}: pass allowRetarget=true (and confirm=true)`,
      'target-refused'
    );
  }
  return target;
}

/**
 * Restore a successful Docker volume backup onto the original source or a retargeted host.
 * Artifact must be local or downloadable from S3, Bro, or an SSH dest with key auth.
 */
export async function restoreDockerVolumeBackup(
  historyId: string,
  volumeNameOrOptions?: string | RestoreTargetOptions
): Promise<{ log: string; volumeName: string }> {
  if (
    typeof volumeNameOrOptions === 'object' &&
    volumeNameOrOptions?.skipRestoreLock
  ) {
    return restoreDockerVolumeBackupUnlocked(historyId, volumeNameOrOptions);
  }
  return withHistoryRestoreLock(historyId, () =>
    restoreDockerVolumeBackupUnlocked(historyId, volumeNameOrOptions)
  );
}

async function restoreDockerVolumeBackupUnlocked(
  historyId: string,
  volumeNameOrOptions?: string | RestoreTargetOptions
): Promise<{ log: string; volumeName: string }> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new Error('Not in Node.js environment');
  }

  const restoreOpts: RestoreTargetOptions =
    typeof volumeNameOrOptions === 'string'
      ? { volumeName: volumeNameOrOptions }
      : volumeNameOrOptions || {};
  const signal = restoreOpts.signal;
  const liveLog = (text: string) => {
    if (text) restoreOpts.onLog?.(text.endsWith('\n') ? text : `${text}\n`);
  };
  const livePhase = (phase: string) => restoreOpts.onPhase?.(phase);
  signal?.throwIfAborted();

  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    with: {
      backupConfig: {
        with: {
          server: true,
          destinationServer: true,
          destinationS3Profile: true,
          destinationPeer: true,
        },
      },
    },
  });

  if (!historyEntry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }

  if (historyEntry.status !== 'success') {
    throw restoreRequestError('Only successful backups can be restored', 'not-restorable');
  }

  const config = historyEntry.backupConfig;
  if (!config) {
    throw restoreRequestError(
      'Backup configuration not found for this history entry',
      'not-found',
      404
    );
  }

  const snapshot = parseHistoryRestoreSnapshot(historyEntry.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);

  if (effective.sourceType !== 'docker_volume') {
    throw restoreRequestError(
      'Restore is only supported for Docker volume backups',
      'not-restorable'
    );
  }

  if (!historyEntry.artifactPath) {
    throw restoreRequestError(
      'This backup has no stored artifact path and cannot be restored',
      'artifact-missing'
    );
  }
  assertHistoryArtifactRestorable(historyEntry);

  const endpoints = await loadRestoreEndpointRows(config, effective);

  const targetVolume = resolveRestoreTarget(
    effective.volumeName ?? effective.sourcePath,
    restoreOpts.volumeName,
    restoreOpts,
    'volume'
  );
  const host = resolveRestoreHost({
    sourceKind: effective.sourceKind,
    originalServerId: effective.serverId,
    targetServerId: restoreOpts.targetServerId,
    allowRetarget: restoreOpts.allowRetarget,
    confirm: restoreOpts.confirm,
  });
  signal?.throwIfAborted();
  const includeSelection =
    restoreOpts.includePaths !== undefined
      ? normalizeSelectionPaths(restoreOpts.includePaths)
      : null;
  const preserveVolumeDirs = includeSelection
    ? implicitParentSelectionPaths(includeSelection).filter(Boolean)
    : [];
  let resolvedArtifact: ResolvedRestoreArtifactInput | null = null;
  let selectiveTempDir: string | null = null;
  let restoreInput: RestoreArtifactInput;
  let artifactLogLine: string;
  try {
    if (includeSelection) {
      livePhase('resolving artifact');
      liveLog(`Preparing selective restore for volume ${targetVolume}…`);
      const staged = await stageSelectiveArchive({
        historyId: historyEntry.id,
        configId: historyEntry.configId,
        artifactPath: historyEntry.artifactPath,
        artifactSha256: historyEntry.artifactSha256 ?? null,
        effective,
        endpoints,
        candidateRootName: null,
        selection: includeSelection,
        mode: 'volume',
        signal,
        liveLog,
      });
      for (const warning of staged.warnings) liveLog(`Warning: ${warning}`);
      selectiveTempDir = staged.tempDir;
      restoreInput = fileRestoreInput(staged.tarGzPath);
      artifactLogLine = `Selective restore: ${includeSelection.length} requested path(s), ${staged.files} file(s), ${staged.bytes} bytes`;
      liveLog(artifactLogLine);
    } else {
      livePhase('resolving artifact');
      liveLog(`Resolving restore artifact for volume ${targetVolume}…`);
      resolvedArtifact = await resolveRestoreArtifactInput({
        artifactPath: historyEntry.artifactPath,
        destinationKind: effective.destinationKind,
        destinationS3Profile: endpoints.destinationS3Profile,
        destinationPeer: endpoints.destinationPeer,
        destinationServer: endpoints.destinationServer,
        enableDedup: effective.enableDedup,
        expectedSha256: historyEntry.artifactSha256,
        historyId: historyEntry.id,
        configId: historyEntry.configId,
        purpose: 'restore',
        streamPasses: 'archive check pass, then extract pass',
        signal,
      });
      restoreInput = resolvedArtifact.input;
      artifactLogLine =
        resolvedArtifact.modeLog ??
        (resolvedArtifact.tempDir ? 'Materialized artifact on this host for restore' : '');
      if (resolvedArtifact.modeLog) liveLog(resolvedArtifact.modeLog);
    }

    signal?.throwIfAborted();
    if (host.kind === 'local') {
      livePhase('restoring volume');
      liveLog(`Restoring volume ${targetVolume}…`);
      const restored = await restoreDockerVolumeLocal(targetVolume, restoreInput, {
        signal,
        onNote: liveLog,
        preserveExistingMetadata: includeSelection !== null,
        preserveDirs: preserveVolumeDirs,
      });
      signal?.throwIfAborted();
      const log = [
        LOG_SECTION.restore,
        '',
        `Volume: ${targetVolume}`,
        `Artifact: ${historyEntry.artifactPath}`,
        artifactLogLine,
        'Transfer: streamed into the volume (no temp copy on disk)',
        ...(restored.notes ?? []),
        restored.stderr?.trim() ? `--- extract stderr ---\n${restored.stderr.trim()}` : '',
        'Restore completed successfully.',
      ]
        .filter(Boolean)
        .join('\n');
      liveLog(log);
      return { log, volumeName: targetVolume };
    }

    const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
    const serverConfig = normalizeServer(targetServer);

    let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
    let cleanupIdentity: (() => Promise<void>) | undefined;

    try {
      livePhase('connecting to target host');
      ssh = await connectToServer(
        serverConfig,
        signal ? { signal } : undefined
      );

      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const { path: keyPath, cleanup: cleanupKeyFile } =
        await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = cleanupKeyFile;
      signal?.throwIfAborted();
      livePhase('restoring volume');
      liveLog(`Restoring volume ${targetVolume} to ${targetServer.name}…`);

      let restored: Awaited<ReturnType<typeof restoreDockerVolume>>;
      try {
        restored = await restoreDockerVolume({
          ssh,
          volumeName: targetVolume,
          input: restoreInput,
          target: {
            username: targetServer.username,
            host: targetServer.host,
            port: targetServer.port,
            identityKeyPath: keyPath,
          },
          signal,
          onNote: liveLog,
          preserveExistingMetadata: includeSelection !== null,
          preserveDirs: preserveVolumeDirs,
        });
      } catch (error) {
        if (host.retargeted) {
          throw restoreRetargetHostError(targetServer.name, error);
        }
        throw error;
      }
      signal?.throwIfAborted();

      const log = [
        LOG_SECTION.restore,
        '',
        `Volume: ${targetVolume}`,
        `Host: ${targetServer.name} (${targetServer.host})`,
        `Artifact: ${historyEntry.artifactPath}`,
        artifactLogLine,
        'Transfer: streamed over SSH (no temp space used on the host)',
        ...(restored.notes ?? []),
        restored.stderr?.trim() ? `--- extract stderr ---\n${restored.stderr.trim()}` : '',
        'Restore completed successfully.',
      ]
        .filter(Boolean)
        .join('\n');

      liveLog(log);
      return { log, volumeName: targetVolume };
    } finally {
      await cleanupIdentity?.();
      ssh?.dispose();
    }
  } catch (error) {
    if (error instanceof DockerVolumeArchiveError) {
      throw restoreRequestError(
        `Refusing to restore Docker volume ${targetVolume}: ${error.message}`,
        'not-restorable'
      );
    }
    throw translateRestoreWriteError(error, targetVolume);
  } finally {
    if (selectiveTempDir) {
      await fs.rm(selectiveTempDir, { recursive: true, force: true }).catch(() => {});
    }
    await resolvedArtifact?.dispose();
  }
}

/**
 * Restore a successful database dump onto the original source or a retargeted host
 * using this job’s connection settings. Artifact must be local or downloadable from
 * S3, Bro, or an SSH dest with key auth.
 */
export async function restoreDatabaseBackup(
  historyId: string,
  databaseNameOrOptions?: string | RestoreTargetOptions
): Promise<{ log: string; database: string }> {
  if (
    typeof databaseNameOrOptions === 'object' &&
    databaseNameOrOptions?.skipRestoreLock
  ) {
    return restoreDatabaseBackupUnlocked(historyId, databaseNameOrOptions);
  }
  return withHistoryRestoreLock(historyId, () =>
    restoreDatabaseBackupUnlocked(historyId, databaseNameOrOptions)
  );
}

async function restoreDatabaseBackupUnlocked(
  historyId: string,
  databaseNameOrOptions?: string | RestoreTargetOptions
): Promise<{ log: string; database: string }> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new Error('Not in Node.js environment');
  }

  const restoreOpts: RestoreTargetOptions =
    typeof databaseNameOrOptions === 'string'
      ? { databaseName: databaseNameOrOptions }
      : databaseNameOrOptions || {};
  const signal = restoreOpts.signal;
  const liveLog = (text: string) => {
    if (text) restoreOpts.onLog?.(text.endsWith('\n') ? text : `${text}\n`);
  };
  const livePhase = (phase: string) => restoreOpts.onPhase?.(phase);
  signal?.throwIfAborted();

  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    with: {
      backupConfig: {
        with: {
          server: true,
          destinationServer: true,
          destinationS3Profile: true,
          destinationPeer: true,
        },
      },
    },
  });

  if (!historyEntry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }

  if (historyEntry.status !== 'success') {
    throw restoreRequestError('Only successful backups can be restored', 'not-restorable');
  }

  const config = historyEntry.backupConfig;
  if (!config) {
    throw restoreRequestError(
      'Backup configuration not found for this history entry',
      'not-found',
      404
    );
  }

  const snapshot = parseHistoryRestoreSnapshot(historyEntry.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);

  // A copy row stores placeholders for every source field, including the
  // database password (never written into a snapshot). Restore from a copy run
  // therefore reads the parent's stored credentials.
  let parentConfig: Awaited<ReturnType<typeof loadParentRestoreDbConfig>> = null;
  if (snapshot?.copyOfConfigId) {
    parentConfig = await loadParentRestoreDbConfig(snapshot.copyOfConfigId);
  }

  if (effective.sourceType !== 'database') {
    throw restoreRequestError(
      'Restore is only supported for database backups',
      'not-restorable'
    );
  }

  if (!historyEntry.artifactPath) {
    throw restoreRequestError(
      'This backup has no stored artifact path and cannot be restored',
      'artifact-missing'
    );
  }
  assertHistoryArtifactRestorable(historyEntry);

  // Legacy rows (no snapshot) restore with today's live engine. Editing a
  // config from SQLite to Postgres (or back) would otherwise gunzip a SQL text
  // dump straight over a SQLite file (or pipe a binary SQLite file into psql).
  const artifactEngine = databaseArtifactEngine(historyEntry.artifactPath);
  const targetEngine = effective.dbEngine ?? config.dbEngine;
  if (artifactEngine === 'sqlite' && targetEngine && targetEngine !== 'sqlite') {
    throw restoreRequestError(
      `This run is a SQLite snapshot (${path.posix.basename(historyEntry.artifactPath)}) but the backup config now uses ${targetEngine}. It cannot be restored with the live database settings.`,
      'not-restorable'
    );
  }
  if (artifactEngine === 'server' && targetEngine === 'sqlite') {
    throw restoreRequestError(
      `This run is a Postgres/MySQL dump (${path.posix.basename(historyEntry.artifactPath)}) but the backup config now uses SQLite. It cannot be restored with the live database settings.`,
      'not-restorable'
    );
  }

  const targetDatabase = resolveRestoreTarget(
    effective.dbName ?? effective.sourcePath,
    restoreOpts.databaseName,
    restoreOpts,
    'database'
  );
  if ((effective.dbEngine || config.dbEngine) !== 'sqlite') {
    const nameError = restoreDatabaseNameError(
      targetDatabase,
      effective.dbEngine ?? config.dbEngine
    );
    if (nameError) throw restoreRequestError(nameError, 'invalid-request', 400);
  }
  const host = resolveRestoreHost({
    sourceKind: effective.sourceKind,
    originalServerId: effective.serverId,
    targetServerId: restoreOpts.targetServerId,
    allowRetarget: restoreOpts.allowRetarget,
    confirm: restoreOpts.confirm,
  });
  // SQLite "databases" are filesystem paths. Guard the target on both sides:
  // a local restore onto the system tree, an SSH push onto the remote one.
  const sqliteTarget =
    (effective.dbEngine || '') === 'sqlite'
      ? host.kind === 'local'
        ? assertRestorableLocalTarget(targetDatabase)
        : assertRestorableRemoteTarget(targetDatabase)
      : targetDatabase;

  const connection = resolveDbRestoreConnection({
    effective,
    config,
    parent: parentConfig,
  });
  if (
    databaseTargetIsRetarget(restoreOpts.databaseTarget, connection) &&
    !restoreOpts.allowRetarget
  ) {
    throw restoreRequestError(
      'Refusing to restore to a different database connection: pass allowRetarget=true (and confirm=true)',
      'target-refused'
    );
  }
  const resolvedConnection = resolveRestoreDatabaseConnection({
    connection,
    target: restoreOpts.databaseTarget,
    createDatabase: restoreOpts.createDatabase,
  });

  const endpoints = await loadRestoreEndpointRows(config, effective);
  let resolvedArtifact: ResolvedRestoreArtifactInput | null = null;

  try {
    signal?.throwIfAborted();
    livePhase('resolving artifact');
    liveLog(`Resolving restore artifact for database ${targetDatabase}…`);
    const isSqliteRestore = (effective.dbEngine || config.dbEngine) === 'sqlite';
    resolvedArtifact = await resolveRestoreArtifactInput({
      artifactPath: historyEntry.artifactPath,
      destinationKind: effective.destinationKind,
      destinationS3Profile: endpoints.destinationS3Profile,
      destinationPeer: endpoints.destinationPeer,
      destinationServer: endpoints.destinationServer,
      enableDedup: effective.enableDedup,
      expectedSha256: historyEntry.artifactSha256,
      historyId: historyEntry.id,
      configId: historyEntry.configId,
      purpose: 'restore',
      streamPasses: isSqliteRestore
        ? 'single pass into a temp file next to the target, renamed only after the size check'
        : 'gzip verify pass, then load pass',
      signal,
    });
    const restoreInput = resolvedArtifact.input;
    const artifactLogLine =
      resolvedArtifact.modeLog ??
      (resolvedArtifact.tempDir ? 'Materialized artifact on this host for restore' : '');
    if (resolvedArtifact.modeLog) liveLog(resolvedArtifact.modeLog);
    signal?.throwIfAborted();

    const dbConn = connectionFromConfig({
      ...config,
      dbEngine: resolvedConnection.dbEngine as typeof config.dbEngine,
      // Restore into the database the dump came from, not wherever the live
      // config points now.
      dbHost: resolvedConnection.dbHost as typeof config.dbHost,
      dbPort: resolvedConnection.dbPort as typeof config.dbPort,
      dbUser: resolvedConnection.dbUser as typeof config.dbUser,
      dbClient: resolvedConnection.dbClient as typeof config.dbClient,
      dbContainer: resolvedConnection.dbContainer as typeof config.dbContainer,
      dbPassword: resolvedConnection.dbPassword,
      // SQLite "databases" are filesystem paths: a restore writes over a file.
      // sqliteTarget already applied the local/remote target guard.
      sourcePath: sqliteTarget,
    });
    const connectionLine =
      dbConn.engine === 'sqlite'
        ? ''
        : `Connection: ${dbConn.user}@${dbConn.host || '127.0.0.1'}:${
            dbConn.port ?? (dbConn.engine === 'postgres' ? 5432 : 3306)
          } (${dbConn.client}${
            dbConn.client === 'docker' && dbConn.container
              ? `, container ${dbConn.container}`
              : ''
          })`;

    if (host.kind === 'local') {
      livePhase('loading database');
      liveLog(`Restoring database ${dbConn.database} (${dbConn.engine})…`);
      const restored = await restoreDatabaseLocal(dbConn, restoreInput, {
        signal,
        onLog: liveLog,
        createDatabase: restoreOpts.createDatabase,
      });
      signal?.throwIfAborted();
      const log = [
        LOG_SECTION.restore,
        '',
        `Engine: ${dbConn.engine}`,
        `Database: ${dbConn.database}`,
        `Client: ${dbConn.client}`,
        connectionLine,
        `Artifact: ${historyEntry.artifactPath}`,
        artifactLogLine,
        ...(restored.notes ?? []),
        restored.stdout?.trim() ? `--- restore stdout ---\n${restored.stdout.trim()}` : '',
        restored.stderr?.trim() ? `--- restore stderr ---\n${restored.stderr.trim()}` : '',
        'Restore completed successfully.',
      ]
        .filter(Boolean)
        .join('\n');
      liveLog(log);
      return { log, database: dbConn.database };
    }

    const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
    const serverConfig = normalizeServer(targetServer);
    let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
    let cleanupIdentity: (() => Promise<void>) | undefined;

    try {
      livePhase('connecting to target host');
      ssh = await connectToServer(
        serverConfig,
        signal ? { signal } : undefined
      );
      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const { path: keyPath, cleanup: cleanupKeyFile } =
        await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = cleanupKeyFile;
      signal?.throwIfAborted();
      livePhase('loading database');
      liveLog(`Restoring database ${dbConn.database} on ${targetServer.name}…`);

      let restored: Awaited<ReturnType<typeof restoreDatabaseRemote>>;
      try {
        restored = await restoreDatabaseRemote({
          ssh,
          conn: dbConn,
          input: restoreInput,
          target: {
            username: targetServer.username,
            host: targetServer.host,
            port: targetServer.port,
            identityKeyPath: keyPath,
          },
          signal,
          onLog: liveLog,
          createDatabase: restoreOpts.createDatabase,
        });
      } catch (error) {
        if (host.retargeted) {
          throw restoreRetargetHostError(targetServer.name, error);
        }
        throw error;
      }
      signal?.throwIfAborted();

      const log = [
        LOG_SECTION.restore,
        '',
        `Engine: ${dbConn.engine}`,
        `Database: ${dbConn.database}`,
        `Client: ${dbConn.client}`,
        connectionLine,
        `Host: ${targetServer.name} (${targetServer.host})`,
        `Artifact: ${historyEntry.artifactPath}`,
        artifactLogLine,
        ...(restored.notes ?? []),
        'Transfer: streamed over SSH (no temp archive on the host)',
        restored.stderr?.trim() ? `--- restore stderr ---\n${restored.stderr.trim()}` : '',
        'Restore completed successfully.',
      ]
        .filter(Boolean)
        .join('\n');

      liveLog(log);
      return { log, database: dbConn.database };
    } finally {
      await cleanupIdentity?.();
      ssh?.dispose();
    }
  } catch (error) {
    throw translateRestoreWriteError(error, targetDatabase);
  } finally {
    await resolvedArtifact?.dispose();
  }
}

/**
 * Restore a successful path backup onto the original source or a retargeted host
 * (local path, SSH path, or S3 prefix). Artifact must be on this host, in S3, on a
 * bro peer, or on an SSH destination with key auth.
 */
export async function restorePathBackup(
  historyId: string,
  options?: RestoreTargetOptions
): Promise<{ log: string; targetPath: string }> {
  if (options?.skipRestoreLock) {
    return restorePathBackupUnlocked(historyId, options);
  }
  return withHistoryRestoreLock(historyId, () =>
    restorePathBackupUnlocked(historyId, options)
  );
}

async function restorePathBackupUnlocked(
  historyId: string,
  options?: RestoreTargetOptions
): Promise<{ log: string; targetPath: string }> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new Error('Not in Node.js environment');
  }

  const signal = options?.signal;
  const liveLog = (text: string) => {
    if (text) options?.onLog?.(text.endsWith('\n') ? text : `${text}\n`);
  };
  const livePhase = (phase: string) => options?.onPhase?.(phase);
  signal?.throwIfAborted();

  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    with: {
      backupConfig: {
        with: {
          server: true,
          destinationServer: true,
          destinationS3Profile: true,
          sourceS3Profile: true,
          destinationPeer: true,
        },
      },
    },
  });

  if (!historyEntry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }

  if (historyEntry.status !== 'success') {
    throw restoreRequestError('Only successful backups can be restored', 'not-restorable');
  }

  const config = historyEntry.backupConfig;
  if (!config) {
    throw restoreRequestError(
      'Backup configuration not found for this history entry',
      'not-found',
      404
    );
  }

  const snapshot = parseHistoryRestoreSnapshot(historyEntry.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);
  const preserveMetadata = Boolean(effective.preserveMetadata);

  if (effective.sourceType !== 'path') {
    throw restoreRequestError(
      'This restore path is only for path backups',
      'not-restorable'
    );
  }

  if (!historyEntry.artifactPath) {
    throw restoreRequestError(
      'This backup has no stored artifact path and cannot be restored',
      'artifact-missing'
    );
  }
  assertHistoryArtifactRestorable(historyEntry);

  const targetPath = resolveRestoreTarget(
    effective.sourcePath,
    options?.targetPath,
    options,
    'path'
  );
  const host = resolveRestoreHost({
    sourceKind: effective.sourceKind,
    originalServerId: effective.serverId,
    targetServerId: options?.targetServerId,
    allowRetarget: options?.allowRetarget,
    confirm: options?.confirm,
  });
  // A remote target is a POSIX path on another machine: refuse `/`, system
  // trees and the remote SSH directory before downloading the artifact.
  const remoteTargetPath =
    host.kind === 'server' ? assertRestorableRemoteTarget(targetPath) : null;
  const endpoints = await loadRestoreEndpointRows(config, effective);

  // One file restored in place: its target is the file, not a folder to fill.
  const singleFileInPlace =
    effective.snapshot?.sourceIsFile === true && targetPath === effective.sourcePath;
  if (options?.includePaths !== undefined && !singleFileInPlace) {
    try {
      return await restorePathSelectionUnlocked({
        historyId,
        historyEntry,
        config,
        effective,
        endpoints,
        host,
        targetPath,
        remoteTargetPath,
        options,
        liveLog,
        livePhase,
      });
    } catch (error) {
      throw translateRestoreWriteError(error, targetPath);
    }
  }

  let tempDir: string | null = null;
  let resolvedInput: ResolvedRestoreArtifactInput | null = null;
  let artifactModeLog: string | null = null;
  const transferLines: string[] = [];
  /** Older runs of this backup that share a non-versioned run's folder. */
  let olderRuns: string[] = [];
  /** Plain S3 trees: keep the permissions of files already at the target. */
  let treeRsyncFlags: string[] | undefined;

  try {
    signal?.throwIfAborted();
    livePhase('resolving artifact');
    liveLog(`Resolving restore artifact for path ${targetPath}…`);
    let treePath = '';
    let treeSymlinks = 0;
    let streamInput: RestoreArtifactStreamInput | null = null;
    if (isChunkManifestArtifactPath(historyEntry.artifactPath, effective.enableDedup)) {
      // Deduplicated: stream the archive from the chunk store (verify pass,
      // then a tar pass into the target), or stage + extract as before when
      // the temp dir clearly has room for the archive and its tree.
      resolvedInput = await resolveRestoreArtifactInput({
        artifactPath: historyEntry.artifactPath,
        destinationKind: effective.destinationKind,
        destinationS3Profile: endpoints.destinationS3Profile,
        destinationPeer: endpoints.destinationPeer,
        destinationServer: endpoints.destinationServer,
        enableDedup: effective.enableDedup,
        expectedSha256: historyEntry.artifactSha256,
        historyId: historyEntry.id,
        configId: historyEntry.configId,
        purpose: 'restore',
        streamPasses: 'archive check pass, then extract pass',
        stageEstimateBytes: ({ storedBytes, rawSize }) => storedBytes + rawSize,
        signal,
      });
      artifactModeLog = resolvedInput.modeLog;
      if (artifactModeLog) liveLog(artifactModeLog);
      if (resolvedInput.input.kind === 'stream') {
        streamInput = resolvedInput.input;
      } else {
        const extracted = await extractTarGzArchive(resolvedInput.input.path, signal);
        tempDir = extracted.tempDir;
        treePath = await singleFileOrTree(extracted.treePath, effective);
        treeSymlinks = extracted.symlinks;
        transferLines.push(...extracted.notes);
        await resolvedInput.dispose();
        resolvedInput = null;
      }
    } else {
      const resolvedTree = await resolveLocalPathRestoreTree({
        artifactPath: historyEntry.artifactPath,
        destinationKind: effective.destinationKind,
        destinationS3Profile: endpoints.destinationS3Profile,
        destinationPeer: endpoints.destinationPeer,
        destinationServer: endpoints.destinationServer,
        enableDedup: effective.enableDedup,
        preserveMetadata,
        expectedSha256: historyEntry.artifactSha256,
        historyId: historyEntry.id,
        configId: historyEntry.configId,
        signal,
      });
      treePath = await singleFileOrTree(resolvedTree.treePath, effective);
      tempDir = resolvedTree.tempDir;
      const nested = await unwrapNestedServerTree({ treePath, effective, history: historyEntry });
      if (nested) {
        treePath = nested.treePath;
        transferLines.push(nested.log);
      } else {
        const older = await otherRunExcludes({
          config: { ...effective, id: historyEntry.configId },
          historyId: historyEntry.id,
          artifactPath: historyEntry.artifactPath,
        });
        olderRuns = older.patterns;
        if (older.count > 0) {
          transferLines.push(
            `Skipped ${older.count} older backup item(s) stored in the same folder`
          );
        }
      }
      if (resolvedTree.s3Tree) {
        treeRsyncFlags = [...S3_TREE_RESTORE_RSYNC_FLAGS];
        transferLines.push(...resolvedTree.s3Tree.warnings, S3_TREE_RESTORE_NOTE);
      }
      treeSymlinks = resolvedTree.symlinks ?? 0;
      transferLines.push(...(resolvedTree.notes ?? []));
    }
    signal?.throwIfAborted();

    if (streamInput) {
      // Pass 1: full safety check + layout over one complete pass; nothing
      // touches the target before it ended cleanly.
      livePhase('checking archive');
      liveLog('Checking the archive (full pass before anything is written)…');
      const scan = await scanPathRestoreArchive(streamInput.open(signal), {
        allowExternalSymlinks: true,
        signal,
      });
      signal?.throwIfAborted();
      if (effective.snapshot?.sourceIsFile && scan.layout.kind !== 'file') {
        // A deduplicated copy of a single file kept on S3 holds its folder.
        throw restoreRequestError(
          'This copy stores a single file inside a folder; use Browse files, select the file and restore it into a folder',
          'not-restorable'
        );
      }
      const what = scan.layout.kind === 'file' ? 'file' : 'path';
      if (host.kind === 'local') {
        const dest = assertRestorableLocalTarget(targetPath, {
          protectedPaths: [effective.destinationKind === 'local' ? effective.destinationPath : null],
        });
        livePhase('restoring path');
        liveLog(`Restoring local ${what} ${dest}…`);
        const restored = await restorePathStreamLocal({
          input: streamInput,
          scan,
          target: dest,
          signal,
          runTar: (o) =>
            restoreTransportDeps.streamFileToCommandInput({ ...o, label: 'tar extract' }),
        });
        signal?.throwIfAborted();
        transferLines.push(...restored.lines);
      } else if (host.kind === 'server') {
        const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
        const serverConfig = normalizeServer(targetServer);
        const serverTargetPath = remoteTargetPath ?? targetPath;
        let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
        let cleanupIdentity: (() => Promise<void>) | undefined;
        try {
          livePhase('connecting to target host');
          ssh = await connectToServer(serverConfig, signal ? { signal } : undefined);
          const privateKey = await resolvePrivateKeyForServer(serverConfig);
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          signal?.throwIfAborted();
          livePhase('restoring path');
          liveLog(`Restoring ${what} to ${targetServer.name}:${serverTargetPath}…`);
          const restored = await restorePathStreamRemote({
            ssh,
            target: {
              username: targetServer.username,
              host: targetServer.host,
              port: targetServer.port,
              identityKeyPath: keyPath,
            },
            targetLabel: `${targetServer.host}:${serverTargetPath}`,
            targetPath: serverTargetPath,
            input: streamInput,
            scan,
            signal,
            streamToRemote: (o) => restoreTransportDeps.streamFileToRemoteCommand(o),
          });
          signal?.throwIfAborted();
          transferLines.push(`Host: ${targetServer.name}`, ...restored.lines);
        } finally {
          await cleanupIdentity?.();
          ssh?.dispose();
        }
      } else if (host.kind === 's3') {
        if (!endpoints.sourceS3Profile) {
          throw restoreRequestError(
            'Source S3 profile is missing; cannot restore path backup',
            'destination-missing'
          );
        }
        const profile = normalizeS3ProfileFields(toS3ProfileConfig(endpoints.sourceS3Profile));
        livePhase('restoring path');
        liveLog(`Restoring path to s3://${profile.bucket}/${normalizeS3Prefix(targetPath)}…`);
        const input = streamInput;
        const restored = await withS3Client(profile, (client) =>
          restorePathStreamS3({
            input,
            scan,
            bucket: profile.bucket,
            targetPath,
            sink: createS3RestoreSink(client, profile.bucket, signal),
            signal,
          })
        );
        signal?.throwIfAborted();
        transferLines.push(
          `S3 restore: tar stream → ${formatS3ArtifactPath(profile.bucket, restored.firstKey)}`,
          ...restored.lines
        );
      } else {
        throw restoreRequestError(
          `Unsupported restore host kind: ${host.kind}`,
          'not-restorable'
        );
      }
    } else {
      // A single-file source restores to the exact target path (its parent is
      // created, not the target), instead of a directory tree.
      const singleFile = await isSingleFileRestoreTree(treePath);
      if (singleFile) transferLines.push('Single-file backup: restored to the exact target path');

      if (host.kind === 'local' && singleFile) {
        const dest = assertRestorableLocalTarget(targetPath, {
          protectedPaths: [effective.destinationKind === 'local' ? effective.destinationPath : null],
        });
        livePhase('restoring path');
        liveLog(`Restoring local file ${dest}…`);
        const copied = await restoreSingleFileLocal(treePath, dest, {
          signal,
          additionalOptions: treeRsyncFlags,
          preserveMetadata,
        });
        signal?.throwIfAborted();
        transferLines.push(
          `Local restore: ${treePath} → ${dest}`,
          copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
          copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
        );
      } else if (host.kind === 'local') {
        const dest = assertRestorableLocalTarget(targetPath, {
          protectedPaths: [effective.destinationKind === 'local' ? effective.destinationPath : null],
        });
        livePhase('restoring path');
        liveLog(`Restoring local path ${dest}…`);
        const copied = await localPathCopy(
          treePath,
          dest,
          olderRuns,
          undefined,
          undefined,
          undefined,
          signal,
          preserveMetadata,
          { restore: true },
          undefined,
          treeRsyncFlags
        );
        signal?.throwIfAborted();
        transferLines.push(
          `Local restore: ${treePath} → ${dest}`,
          copied.stdout?.trim() ? `--- rsync stdout ---\n${copied.stdout.trim()}` : '',
          copied.stderr?.trim() ? `--- rsync stderr ---\n${copied.stderr.trim()}` : ''
        );
      } else if (host.kind === 'server') {
        const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
        const serverConfig = normalizeServer(targetServer);
        const serverTargetPath = remoteTargetPath ?? targetPath;
        let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
        let cleanupIdentity: (() => Promise<void>) | undefined;
        try {
          livePhase('connecting to target host');
          ssh = await connectToServer(
            serverConfig,
            signal ? { signal } : undefined
          );
          const privateKey = await resolvePrivateKeyForServer(serverConfig);
          const { path: keyPath, cleanup: cleanupKeyFile } =
            await writeTemporarySshIdentityFile(privateKey);
          cleanupIdentity = cleanupKeyFile;
          signal?.throwIfAborted();
          livePhase('restoring path');
          liveLog(`Restoring path to ${targetServer.name}:${serverTargetPath}…`);
          let restoreRsyncAvailable = false;
          if (singleFile) {
            const caps = await getBackupTransportCapabilities(ssh);
            assertNotRestrictedShell(caps.restrictedShell);
            restoreRsyncAvailable = caps.rsyncAvailable;
          }
          const push = singleFile
            ? await restoreSingleFileToServer({
                ssh,
                additionalOptions: treeRsyncFlags,
                keepExistingMode: treeRsyncFlags !== undefined,
                server: targetServer,
                file: treePath,
                target: serverTargetPath,
                keyPath,
                rsyncAvailable: restoreRsyncAvailable,
                signal,
                preserveMetadata,
              })
            : await pushPathToServer({
                ssh,
                server: targetServer,
                localSource: treePath,
                remoteDestination: serverTargetPath,
                keyPath,
                excludePatterns: olderRuns,
                additionalOptions: treeRsyncFlags,
                keepExistingModes: treeRsyncFlags !== undefined,
                preserveMetadata,
                signal,
                restore: true,
              });
          signal?.throwIfAborted();
          transferLines.push(
            `Remote restore: ${treePath} → ${targetServer.host}:${serverTargetPath}`,
            `Host: ${targetServer.name}`,
            `Transfer: ${push.method}`,
            push.stdout?.trim() ? `--- push stdout ---\n${push.stdout.trim()}` : '',
            push.stderr?.trim() ? `--- push stderr ---\n${push.stderr.trim()}` : ''
          );
        } finally {
          await cleanupIdentity?.();
          ssh?.dispose();
        }
      } else if (host.kind === 's3') {
        if (!endpoints.sourceS3Profile) {
          throw restoreRequestError(
            'Source S3 profile is missing; cannot restore path backup',
            'destination-missing'
          );
        }
        const profile = toS3ProfileConfig(endpoints.sourceS3Profile);
        const prefix = normalizeS3Prefix(targetPath);
        livePhase('restoring path');
        liveLog(`Restoring path to s3://${profile.bucket}/${prefix}…`);
        signal?.throwIfAborted();
        if (singleFile) {
          const uploaded = await restoreSingleFileToS3(profile, treePath, targetPath, {
            signal,
            uploadFile,
          });
          signal?.throwIfAborted();
          transferLines.push(
            `S3 restore: ${treePath} → ${formatS3ArtifactPath(profile.bucket, uploaded.key)}`,
            'Files: 1',
            `Total size: ${uploaded.size} bytes`
          );
        } else {
          const uploaded = await uploadDirectory(profile, treePath, prefix, {
            signal,
            excludePatterns: olderRuns,
          });
          signal?.throwIfAborted();
          transferLines.push(
            `S3 restore: ${treePath} → ${formatS3ArtifactPath(profile.bucket, prefix)}`,
            `Files: ${uploaded.fileCount}`,
            `Total size: ${uploaded.totalSize} bytes`,
            treeSymlinks > 0 ? `Symlinks not restored: ${treeSymlinks} (S3 cannot store symlinks)` : ''
          );
        }
      } else {
        throw restoreRequestError(
          `Unsupported restore host kind: ${host.kind}`,
          'not-restorable'
        );
      }
    }

    const log = [
      LOG_SECTION.restore,
      '',
      `Restore host: ${host.kind}`,
      `Target path: ${targetPath}`,
      `Artifact: ${historyEntry.artifactPath}`,
      artifactModeLog ?? (tempDir ? 'Materialized artifact on this host for restore' : ''),
      ...transferLines,
      'Restore completed successfully.',
    ]
      .filter(Boolean)
      .join('\n');

    liveLog(log);
    return { log, targetPath };
  } catch (error) {
    throw translateRestoreWriteError(error, targetPath);
  } finally {
    if (tempDir) await removeTree(tempDir);
    await resolvedInput?.dispose();
  }
}

/**
 * Streaming transports used by path/Git restores. Tests replace members on
 * their own (cache-busted) module instance instead of mocking modules.
 */
export const restoreTransportDeps = {
  streamFileToRemoteCommand,
  streamFileToCommandInput,
};

/**
 * Restore a Git bare-mirror archive into a directory (this host or an SSH dest).
 */
export async function restoreGitRepoBackup(
  historyId: string,
  options?: RestoreTargetOptions
): Promise<{ log: string; targetPath: string }> {
  if (options?.skipRestoreLock) {
    return restoreGitRepoBackupUnlocked(historyId, options);
  }
  return withHistoryRestoreLock(historyId, () =>
    restoreGitRepoBackupUnlocked(historyId, options)
  );
}

async function restoreGitRepoBackupUnlocked(
  historyId: string,
  options?: RestoreTargetOptions
): Promise<{ log: string; targetPath: string }> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new Error('Not in Node.js environment');
  }

  const signal = options?.signal;
  const liveLog = (text: string) => {
    if (text) options?.onLog?.(text.endsWith('\n') ? text : `${text}\n`);
  };
  const livePhase = (phase: string) => options?.onPhase?.(phase);
  signal?.throwIfAborted();

  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    with: {
      backupConfig: {
        with: {
          server: true,
          destinationServer: true,
          destinationS3Profile: true,
          sourceS3Profile: true,
          destinationPeer: true,
        },
      },
    },
  });

  if (!historyEntry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }
  if (historyEntry.status !== 'success') {
    throw restoreRequestError('Only successful backups can be restored', 'not-restorable');
  }
  const config = historyEntry.backupConfig;
  if (!config) {
    throw restoreRequestError(
      'Backup configuration not found for this history entry',
      'not-found',
      404
    );
  }

  const snapshot = parseHistoryRestoreSnapshot(historyEntry.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);

  if (effective.sourceType !== 'git_repo') {
    throw restoreRequestError(
      'This restore path is only for Git repository backups',
      'not-restorable'
    );
  }
  if (!historyEntry.artifactPath) {
    throw restoreRequestError(
      'This backup has no stored artifact path and cannot be restored',
      'artifact-missing'
    );
  }
  assertHistoryArtifactRestorable(historyEntry);

  const requested = options?.targetPath?.trim();
  if (!requested) {
    throw restoreRequestError(
      'Git restore requires targetPath (directory to unpack the bare mirror into)'
    );
  }
  if (requested.replace(/\/+$/, '') === '') {
    throw restoreRequestError(
      'Refusing to restore into the filesystem root',
      'target-refused'
    );
  }
  const targetPath = resolveRestoreTarget(requested, requested, options, 'path');
  const host = resolveRestoreHost({
    sourceKind: effective.sourceKind || 'git',
    originalServerId: null,
    targetServerId: options?.targetServerId,
    allowRetarget: options?.allowRetarget,
    confirm: options?.confirm,
  });
  const remoteTargetPath =
    host.kind === 'server' ? assertRestorableRemoteTarget(targetPath) : null;
  const endpoints = await loadRestoreEndpointRows(config, effective);

  let resolvedArtifact: ResolvedRestoreArtifactInput | null = null;
  const transferLines: string[] = [];

  try {
    signal?.throwIfAborted();
    livePhase('resolving artifact');
    liveLog(`Resolving restore artifact for Git mirror ${targetPath}…`);
    resolvedArtifact = await resolveRestoreArtifactInput({
      artifactPath: historyEntry.artifactPath,
      destinationKind: effective.destinationKind,
      destinationS3Profile: endpoints.destinationS3Profile,
      destinationPeer: endpoints.destinationPeer,
      destinationServer: endpoints.destinationServer,
      enableDedup: effective.enableDedup,
      expectedSha256: historyEntry.artifactSha256,
      historyId: historyEntry.id,
      configId: historyEntry.configId,
      purpose: 'restore',
      streamPasses: 'archive check pass, then extract pass',
      signal,
    });
    const input = resolvedArtifact.input;
    const inputLabel = input.kind === 'file' ? input.path : input.label;
    if (resolvedArtifact.modeLog) {
      liveLog(resolvedArtifact.modeLog);
      transferLines.push(resolvedArtifact.modeLog);
    }
    signal?.throwIfAborted();

    // The mirror archive is extracted as root on this host or an SSH target.
    // Apply the same member checks as path restores before any extraction; a
    // stream input is checked over one complete pass, then read again.
    let scan: PathRestoreScan;
    if (input.kind === 'file') {
      scan = await scanPathRestoreArchive(createReadStream(input.path), {
        allowExternalSymlinks: false,
        ignoreZeros: true,
        signal,
      });
    } else {
      livePhase('checking archive');
      scan = await scanPathRestoreArchive(input.open(signal), {
        allowExternalSymlinks: false,
        ignoreZeros: true,
        signal,
      });
    }
    const mirrorName = gitMirrorRootName(scan);
    signal?.throwIfAborted();

    if (host.kind === 'local') {
      const dest = assertRestorableLocalTarget(targetPath, {
        protectedPaths: [effective.destinationKind === 'local' ? effective.destinationPath : null],
      });
      // Refuse a symlink / non-directory / non-bare mirror before writing.
      await inspectLocalGitMirrorTarget(dest, mirrorName);
      livePhase('extracting Git mirror');
      liveLog(`Extracting Git mirror into ${dest}…`);
      await fs.mkdir(dest, { recursive: true });
      const tempDir = await fs.mkdtemp(path.join(dest, GIT_MIRROR_TEMP_PREFIX));
      let preserveTemp = false;
      try {
        try {
          if (input.kind === 'file') {
            await execFileAsync(
              'tar',
              ['-xzf', input.path, '-C', tempDir],
              signal ? { signal } : undefined
            );
          } else {
            await restoreTransportDeps.streamFileToCommandInput({
              argv: ['tar', '-xzf', '-', '-C', tempDir],
              inputStream: input.open(signal),
              inputLabel: input.label,
              signal,
              label: 'tar extract',
            });
          }
          signal?.throwIfAborted();
        } catch (error) {
          throw unchangedGitMirrorError(dest, error);
        }
        let commit: { replacedExisting: boolean };
        try {
          commit = await commitLocalGitMirror({
            tempDir,
            mirrorPath: path.join(dest, mirrorName),
            mirrorName,
          });
        } catch (error) {
          preserveTemp = Boolean((error as { preserveTemp?: boolean }).preserveTemp);
          throw error;
        }
        transferLines.push(
          `Local Git restore: ${inputLabel} → ${dest}`,
          input.kind === 'stream' ? 'Transfer: tar stream (no temporary archive)' : '',
          commit.replacedExisting
            ? `Replaced existing Git mirror at ${path.join(dest, mirrorName)}`
            : ''
        );
      } finally {
        if (!preserveTemp) await removeTree(tempDir);
      }
    } else if (host.kind === 'server') {
      const targetServer = await resolveRestoreTargetServerRow(host, endpoints.sourceServer);
      const serverConfig = normalizeServer(targetServer);
      const serverTargetPath = remoteTargetPath ?? targetPath;
      const mirrorPath = `${serverTargetPath.replace(/\/+$/, '')}/${mirrorName}`;
      const commands = buildRemoteGitMirrorRestoreCommands(serverTargetPath, mirrorName);
      let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
      let cleanupIdentity: (() => Promise<void>) | undefined;
      const commandFailed = (result: {
        code: number | null;
        signal?: NodeJS.Signals | null;
      }) => Boolean(result.signal) || (result.code !== 0 && result.code !== null && result.code !== undefined);
      try {
        livePhase('connecting to target host');
        ssh = await connectToServer(
          serverConfig,
          signal ? { signal } : undefined
        );
        const privateKey = await resolvePrivateKeyForServer(serverConfig);
        const { path: keyPath, cleanup: cleanupKeyFile } =
          await writeTemporarySshIdentityFile(privateKey);
        cleanupIdentity = cleanupKeyFile;

        // Validate the destination and create the temp dir inside it (never
        // the target's /tmp) before any byte is streamed. Let prepare finish
        // even if a cancel arrives so any temp dir it makes is cleaned below.
        const prepared = await ssh.execCommand(commands.prepare);
        if (commandFailed(prepared)) {
          throw new Error(
            `Failed to prepare the Git mirror restore target ${serverTargetPath}: ${
              prepared.stderr || prepared.stdout || `exit ${prepared.code}`
            }`
          );
        }
        const prepareOut = prepared.stdout || '';
        const refusal = remoteGitMirrorRefusal(prepareOut, mirrorPath);
        if (refusal) throw refusal;
        const tmpMatch = /LB_TMP (.+)/.exec(prepareOut);
        const tempDir = tmpMatch ? tmpMatch[1]!.trim() : null;
        const tempBase = tempDir ? path.posix.basename(tempDir) : '';
        const tempSuffix = tempBase.startsWith(GIT_MIRROR_TEMP_PREFIX)
          ? tempBase.slice(GIT_MIRROR_TEMP_PREFIX.length)
          : '';
        if (!tempDir || !/^[A-Za-z0-9]{6}$/.test(tempSuffix)) {
          throw new Error(
            `Failed to create a temporary directory inside ${serverTargetPath}: ${
              prepared.stderr || prepareOut
            }`
          );
        }
        let committed = false;
        let preserveTemp = false;
        try {
          signal?.throwIfAborted();
          // The archive goes over SSH stdin straight into tar in the temp dir:
          // nothing is written to the target server's /tmp.
          livePhase('extracting Git mirror');
          liveLog(`Streaming Git mirror to ${targetServer.name}…`);
          let extracted: { stderr: string };
          try {
            extracted = await restoreTransportDeps.streamFileToRemoteCommand({
              username: targetServer.username,
              host: targetServer.host,
              port: targetServer.port,
              identityKeyPath: keyPath,
              remoteCommand: commands.extract(tempDir),
              ...restoreInputStreamOptions(input, signal),
              signal,
            });
            signal?.throwIfAborted();
          } catch (error) {
            throw restoreRetargetHostError(
              targetServer.name,
              unchangedGitMirrorError(serverTargetPath, error)
            );
          }
          // The swap is a couple of renames; let it finish even if a cancel
          // arrives right now instead of interrupting it halfway.
          const commit = await ssh.execCommand(commands.commit(tempDir));
          const commitOut = commit.stdout || '';
          if (
            commandFailed(commit) ||
            /LB_COMMIT_(?:ROLLBACK_FAILED|ROLLED_BACK|MOVE_OLD_FAILED|FAILED)/.test(commitOut)
          ) {
            const detail = (commit.stderr || commitOut || `exit ${commit.code}`).trim();
            if (commitOut.includes('LB_COMMIT_ROLLBACK_FAILED')) {
              preserveTemp = true;
              throw new Error(
                `Failed to replace Git mirror at ${mirrorPath} and could not restore the previous mirror; it remains at ${tempDir}/previous: ${detail}`
              );
            }
            if (commitOut.includes('LB_COMMIT_ROLLED_BACK')) {
              throw new Error(
                `Failed to replace Git mirror at ${mirrorPath}; the existing mirror was left unchanged: ${detail}`
              );
            }
            throw new Error(
              `Failed to commit Git mirror restore to ${mirrorPath}; the destination was left unchanged: ${detail}`
            );
          }
          committed = true;
          const replaced = commitOut.includes('LB_REPLACED');
          transferLines.push(
            `Remote Git restore: ${inputLabel} → ${targetServer.host}:${serverTargetPath}`,
            `Host: ${targetServer.name}`,
            'Transfer: tar stream over SSH (no temporary archive on the target)',
            replaced ? `Replaced existing Git mirror at ${targetServer.host}:${mirrorPath}` : '',
            extracted.stderr?.trim() ? `--- tar stderr ---\n${extracted.stderr.trim()}` : ''
          );
        } finally {
          if (!committed && !preserveTemp) {
            // Without the abort signal: cleanup must run after a cancel too.
            await ssh.execCommand(commands.cleanup(tempDir)).catch(() => {});
          }
        }
      } finally {
        await cleanupIdentity?.();
        ssh?.dispose();
      }
    } else {
      throw restoreRequestError('Git restore onto S3 is not supported', 'not-restorable');
    }

    const log = [
      `Restored Git mirror to ${targetPath}`,
      ...transferLines,
    ]
      .filter(Boolean)
      .join('\n');
    liveLog(log);
    return { log, targetPath };
  } catch (error) {
    throw translateRestoreWriteError(error, targetPath);
  } finally {
    await resolvedArtifact?.dispose();
  }
}

/**
 * Start a backup for a specific config
 */
export async function startBackup(configId: string): Promise<string> {
  try {
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
      with: {
        server: true,
        destinationServer: true,
        sourceS3Profile: true,
        destinationS3Profile: true,
        destinationPeer: true,
        sourceGitRepo: true,
      },
    });

    if (!config) {
      throw new Error(`Backup configuration with ID ${configId} not found`);
    }

    // A linked copy has no schedule of its own: it re-lands the parent's latest
    // successful artifact, serialized with the parent through the same locks.
    if (config.copyOfConfigId) {
      const { startLinkedCopyRun } = await import('./linked-copy-runner');
      return startLinkedCopyRun(configId);
    }

    // Check + insert under a per-config in-process lock. Without it, two
    // simultaneous requests both pass assertCanStartBackup and both insert.
    const { assertLinkedCopiesIdle } = await import('./linked-copy-runner');
    const historyEntry = await withBackupStartLock(configId, async () => {
      await assertCanStartBackup(configId);
      await assertLinkedCopiesIdle(configId);
      return createBackupHistoryEntry(configId);
    });

    executeBackup(config, historyEntry.id).catch((error) => {
      console.error(`Error executing backup: ${error}`);
    });

    return historyEntry.id;
  } catch (error) {
    console.error('Failed to start backup:', error);
    throw error;
  }
}

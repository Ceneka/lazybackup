/**
 * Restore-relevant snapshot of a backup config, captured on the history row at
 * run start. Restores use these values (not the live config) so editing a
 * backup after it ran cannot silently redirect an old restore.
 *
 * No secrets are stored: credentials/profile keys stay in their own tables and
 * are looked up by the snapshotted ids.
 */
import { CHUNK_MANIFEST_SUFFIX } from '@/lib/dedup/suffix';

export type RestoreSnapshotSourceKind = 'local' | 'server' | 's3' | 'git';
export type RestoreSnapshotDestinationKind = 'local' | 'server' | 's3' | 'peer';
export type RestoreSnapshotSourceType =
  | 'path'
  | 'docker_volume'
  | 'database'
  | 'lazybackup_instance'
  | 'git_repo';

export type RestoreConfigSnapshot = {
  version: 1;
  capturedAt: string;
  sourceKind: RestoreSnapshotSourceKind;
  sourceType: RestoreSnapshotSourceType;
  serverId: string | null;
  sourceS3ProfileId: string | null;
  sourceGitRepoId: string | null;
  sourcePath: string;
  dbEngine: string | null;
  /** Database name (same as sourcePath for database backups). */
  dbName: string | null;
  /**
   * Where the dump came from (not the password, which stays live). Optional:
   * snapshots written before these fields existed fall back to the live config.
   */
  dbHost?: string | null;
  dbPort?: number | null;
  dbUser?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  /** Docker volume name (same as sourcePath for volume backups). */
  volumeName: string | null;
  destinationKind: RestoreSnapshotDestinationKind;
  destinationServerId: string | null;
  destinationS3ProfileId: string | null;
  destinationPeerId: string | null;
  destinationPath: string;
  enableEncryption: boolean;
  /** Destination-side chunk deduplication (the copy's own flag for copy runs). */
  enableDedup: boolean;
  enableVersioning: boolean;
  /** Plain path restore: use rsync -H -A -X -S --numeric-ids (run-scoped). */
  preserveMetadata: boolean;
  /**
   * The source was one file, stored in the artifact folder under its own name
   * (plain copies only; archives describe themselves). Set once the run knows.
   */
  sourceIsFile?: boolean;
  /**
   * `<endpoint>|<bucket>` the profile pointed at when an S3 run started. Only
   * the unchanged-upload check reads it: editing a profile must force an upload.
   */
  destinationS3Location?: string | null;
  /**
   * SHA-256 of the sorted age recipients the run actually encrypted with
   * (active key + recovery recipients). Absent when the run did not encrypt;
   * only the unchanged-upload check reads it.
   */
  encryptionRecipientsHash?: string | null;
  /** Recorded for the history view only; restores are never bandwidth-limited. */
  bandwidthLimitKbps?: number | null;
  /**
   * Linked copy runs only: the copy config this run belongs to and the parent
   * history it copied. Restores still use the parent source fields above.
   */
  copyOfConfigId?: string | null;
  parentHistoryId?: string | null;
};

export type RestoreSnapshotConfigLike = {
  sourceKind?: string | null;
  sourceType?: string | null;
  serverId?: string | null;
  sourceS3ProfileId?: string | null;
  sourceGitRepoId?: string | null;
  sourcePath: string;
  dbEngine?: string | null;
  dbHost?: string | null;
  dbPort?: number | null;
  dbUser?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath: string;
  enableEncryption?: boolean | null;
  enableDedup?: boolean | null;
  enableVersioning?: boolean | null;
  preserveMetadata?: boolean | null;
  bandwidthLimitKbps?: number | null;
};

function normalizeSourceKind(value: string | null | undefined): RestoreSnapshotSourceKind {
  return value === 'local' || value === 's3' || value === 'git' ? value : 'server';
}

function normalizeDestinationKind(
  value: string | null | undefined
): RestoreSnapshotDestinationKind {
  return value === 'server' || value === 's3' || value === 'peer' ? value : 'local';
}

function normalizeSourceType(value: string | null | undefined): RestoreSnapshotSourceType {
  return value === 'docker_volume' ||
    value === 'database' ||
    value === 'lazybackup_instance' ||
    value === 'git_repo'
    ? value
    : 'path';
}

function idOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function buildRestoreSnapshot(
  config: RestoreSnapshotConfigLike,
  options: { capturedAt?: Date } = {}
): RestoreConfigSnapshot {
  const sourceType = normalizeSourceType(config.sourceType);
  const sourcePath = config.sourcePath ?? '';
  return {
    version: 1,
    capturedAt: (options.capturedAt ?? new Date()).toISOString(),
    sourceKind: normalizeSourceKind(config.sourceKind),
    sourceType,
    serverId: idOrNull(config.serverId),
    sourceS3ProfileId: idOrNull(config.sourceS3ProfileId),
    sourceGitRepoId: idOrNull(config.sourceGitRepoId),
    sourcePath,
    dbEngine: sourceType === 'database' ? config.dbEngine ?? null : null,
    dbName: sourceType === 'database' ? sourcePath : null,
    dbHost: sourceType === 'database' ? config.dbHost ?? null : null,
    dbPort: sourceType === 'database' ? config.dbPort ?? null : null,
    dbUser: sourceType === 'database' ? config.dbUser ?? null : null,
    dbClient: sourceType === 'database' ? config.dbClient ?? null : null,
    dbContainer: sourceType === 'database' ? config.dbContainer ?? null : null,
    volumeName: sourceType === 'docker_volume' ? sourcePath : null,
    destinationKind: normalizeDestinationKind(config.destinationKind),
    destinationServerId: idOrNull(config.destinationServerId),
    destinationS3ProfileId: idOrNull(config.destinationS3ProfileId),
    destinationPeerId: idOrNull(config.destinationPeerId),
    destinationPath: config.destinationPath ?? '',
    enableEncryption: Boolean(config.enableEncryption),
    enableDedup: Boolean(config.enableDedup),
    enableVersioning: Boolean(config.enableVersioning),
    preserveMetadata: Boolean(config.preserveMetadata),
    bandwidthLimitKbps: config.bandwidthLimitKbps ?? null,
  };
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Whether a run with this snapshot encrypts its artifact with the age vault:
 * explicit `enableEncryption`, or Bro Space destinations (forced), except
 * instance archives which are only passphrase-wrapped.
 */
export function snapshotEncryptsWithAge(
  snapshot: Pick<RestoreConfigSnapshot, 'sourceType' | 'destinationKind' | 'enableEncryption'>
): boolean {
  if (snapshot.sourceType === 'lazybackup_instance') return false;
  return Boolean(snapshot.enableEncryption) || snapshot.destinationKind === 'peer';
}

/** Parse a stored snapshot; unknown/old shapes fall back to the live config. */
export function parseRestoreSnapshot(value: unknown): RestoreConfigSnapshot | null {
  let raw: unknown = value;
  if (typeof value === 'string') {
    if (!value.trim()) return null;
    try {
      raw = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.sourcePath !== 'string' || typeof obj.destinationPath !== 'string') {
    return null;
  }

  return {
    version: 1,
    capturedAt:
      typeof obj.capturedAt === 'string' ? obj.capturedAt : new Date(0).toISOString(),
    sourceKind: normalizeSourceKind(asStringOrNull(obj.sourceKind)),
    sourceType: normalizeSourceType(asStringOrNull(obj.sourceType)),
    serverId: asStringOrNull(obj.serverId),
    sourceS3ProfileId: asStringOrNull(obj.sourceS3ProfileId),
    sourceGitRepoId: asStringOrNull(obj.sourceGitRepoId),
    sourcePath: obj.sourcePath,
    dbEngine: asStringOrNull(obj.dbEngine),
    dbName: asStringOrNull(obj.dbName),
    ...(Object.prototype.hasOwnProperty.call(obj, 'dbHost')
      ? {
          dbHost: asStringOrNull(obj.dbHost),
          dbPort: typeof obj.dbPort === 'number' ? obj.dbPort : null,
          dbUser: asStringOrNull(obj.dbUser),
          dbClient: asStringOrNull(obj.dbClient),
          dbContainer: asStringOrNull(obj.dbContainer),
        }
      : {}),
    volumeName: asStringOrNull(obj.volumeName),
    destinationKind: normalizeDestinationKind(asStringOrNull(obj.destinationKind)),
    destinationServerId: asStringOrNull(obj.destinationServerId),
    destinationS3ProfileId: asStringOrNull(obj.destinationS3ProfileId),
    destinationPeerId: asStringOrNull(obj.destinationPeerId),
    destinationPath: obj.destinationPath,
    enableEncryption: obj.enableEncryption === true,
    enableDedup: obj.enableDedup === true,
    enableVersioning: obj.enableVersioning === true,
    preserveMetadata: obj.preserveMetadata === true,
    ...(obj.sourceIsFile === true ? { sourceIsFile: true } : {}),
    ...(asStringOrNull(obj.destinationS3Location)
      ? { destinationS3Location: asStringOrNull(obj.destinationS3Location) }
      : {}),
    ...(asStringOrNull(obj.encryptionRecipientsHash)
      ? { encryptionRecipientsHash: asStringOrNull(obj.encryptionRecipientsHash) }
      : {}),
    bandwidthLimitKbps:
      typeof obj.bandwidthLimitKbps === 'number' ? obj.bandwidthLimitKbps : null,
    ...(asStringOrNull(obj.copyOfConfigId)
      ? {
          copyOfConfigId: asStringOrNull(obj.copyOfConfigId),
          parentHistoryId: asStringOrNull(obj.parentHistoryId),
        }
      : {}),
  };
}

export type EffectiveRestoreConfig = {
  snapshot: RestoreConfigSnapshot | null;
  sourceKind: RestoreSnapshotSourceKind;
  sourceType: RestoreSnapshotSourceType;
  serverId: string | null;
  sourceS3ProfileId: string | null;
  sourceGitRepoId: string | null;
  sourcePath: string;
  dbEngine: string | null;
  dbName: string | null;
  /** Dump origin; from the snapshot when it recorded them, else the live config. */
  dbHost: string | null;
  dbPort: number | null;
  dbUser: string | null;
  dbClient: string | null;
  dbContainer: string | null;
  volumeName: string | null;
  destinationKind: RestoreSnapshotDestinationKind;
  destinationServerId: string | null;
  destinationS3ProfileId: string | null;
  destinationPeerId: string | null;
  destinationPath: string;
  enableEncryption: boolean;
  enableDedup: boolean;
  enableVersioning: boolean;
  preserveMetadata: boolean;
};

/**
 * Restore values for a run: the snapshot when present, otherwise the live
 * config (legacy rows created before snapshots existed).
 */
export function effectiveRestoreConfig(
  snapshot: RestoreConfigSnapshot | null,
  config: RestoreSnapshotConfigLike
): EffectiveRestoreConfig {
  const live = buildRestoreSnapshot(config);
  const source = snapshot ?? live;
  return {
    snapshot,
    sourceKind: source.sourceKind,
    sourceType: source.sourceType,
    serverId: source.serverId,
    sourceS3ProfileId: source.sourceS3ProfileId,
    sourceGitRepoId: source.sourceGitRepoId,
    sourcePath: source.sourcePath,
    dbEngine: source.dbEngine,
    dbName: source.dbName,
    dbHost: source.dbHost !== undefined ? source.dbHost : live.dbHost ?? null,
    dbPort: source.dbPort !== undefined ? source.dbPort : live.dbPort ?? null,
    dbUser: source.dbUser !== undefined ? source.dbUser : live.dbUser ?? null,
    dbClient: source.dbClient !== undefined ? source.dbClient : live.dbClient ?? null,
    dbContainer:
      source.dbContainer !== undefined ? source.dbContainer : live.dbContainer ?? null,
    volumeName: source.volumeName,
    destinationKind: source.destinationKind,
    destinationServerId: source.destinationServerId,
    destinationS3ProfileId: source.destinationS3ProfileId,
    destinationPeerId: source.destinationPeerId,
    destinationPath: source.destinationPath,
    enableEncryption: source.enableEncryption,
    enableDedup: source.enableDedup,
    enableVersioning: source.enableVersioning,
    preserveMetadata: source.preserveMetadata,
  };
}

export type DbRestoreConnectionConfig = {
  dbEngine: string | null;
  dbClient: string | null;
  dbContainer: string | null;
  dbHost: string | null;
  dbPort: number | null;
  dbUser: string | null;
  dbPassword: string | null;
};

/**
 * Database connection values for a restore. Snapshot fields win (they record
 * where the dump came from), then the parent config when the run belongs to a
 * linked copy (copy rows store no source credentials and never carry the
 * password in the snapshot), then the live config.
 */
export function resolveDbRestoreConnection(options: {
  /** Snapshot-backed restore values (see {@link effectiveRestoreConfig}). */
  effective: Pick<
    EffectiveRestoreConfig,
    'dbEngine' | 'dbClient' | 'dbContainer' | 'dbHost' | 'dbPort' | 'dbUser'
  >;
  /** The run's own config row (the copy row for a copy run). */
  config: DbRestoreConnectionConfig;
  /** Parent config of a linked copy run, when available. */
  parent?: DbRestoreConnectionConfig | null;
}): DbRestoreConnectionConfig {
  const { effective, config, parent } = options;
  return {
    dbEngine: effective.dbEngine ?? parent?.dbEngine ?? config.dbEngine ?? null,
    dbClient: effective.dbClient ?? parent?.dbClient ?? config.dbClient ?? null,
    dbContainer: effective.dbContainer ?? parent?.dbContainer ?? config.dbContainer ?? null,
    dbHost: effective.dbHost ?? parent?.dbHost ?? config.dbHost ?? null,
    dbPort: effective.dbPort ?? parent?.dbPort ?? config.dbPort ?? null,
    dbUser: effective.dbUser ?? parent?.dbUser ?? config.dbUser ?? null,
    // The password is never part of a snapshot: a copy must read the parent's.
    dbPassword: parent?.dbPassword ?? config.dbPassword ?? null,
  };
}

/** Whether restore-relevant config fields were edited after this run. */
export function snapshotDiffersFromConfig(
  snapshot: RestoreConfigSnapshot,
  config: RestoreSnapshotConfigLike
): boolean {
  const live = buildRestoreSnapshot(config);
  // A copy's snapshot deliberately carries the parent's source: comparing it to
  // the copy row (placeholder source) would always report a change. Only the
  // destination is user-editable on a copy.
  if (snapshot.copyOfConfigId) {
    return (
      snapshot.destinationKind !== live.destinationKind ||
      snapshot.destinationServerId !== live.destinationServerId ||
      snapshot.destinationS3ProfileId !== live.destinationS3ProfileId ||
      snapshot.destinationPeerId !== live.destinationPeerId ||
      snapshot.destinationPath !== live.destinationPath ||
      snapshot.enableEncryption !== live.enableEncryption ||
      snapshot.enableDedup !== live.enableDedup ||
      snapshot.enableVersioning !== live.enableVersioning
    );
  }
  return (
    // bandwidthLimitKbps is intentionally ignored: it only affects run speed,
    // never what a restore does.
    snapshot.sourceKind !== live.sourceKind ||
    snapshot.sourceType !== live.sourceType ||
    snapshot.serverId !== live.serverId ||
    snapshot.sourceS3ProfileId !== live.sourceS3ProfileId ||
    snapshot.sourceGitRepoId !== live.sourceGitRepoId ||
    snapshot.sourcePath !== live.sourcePath ||
    snapshot.dbEngine !== live.dbEngine ||
    snapshot.dbName !== live.dbName ||
    (snapshot.dbHost !== undefined &&
      (snapshot.dbHost !== live.dbHost ||
        snapshot.dbPort !== live.dbPort ||
        snapshot.dbUser !== live.dbUser ||
        snapshot.dbClient !== live.dbClient ||
        snapshot.dbContainer !== live.dbContainer)) ||
    snapshot.volumeName !== live.volumeName ||
    snapshot.destinationKind !== live.destinationKind ||
    snapshot.destinationServerId !== live.destinationServerId ||
    snapshot.destinationS3ProfileId !== live.destinationS3ProfileId ||
    snapshot.destinationPeerId !== live.destinationPeerId ||
    snapshot.destinationPath !== live.destinationPath ||
    snapshot.enableEncryption !== live.enableEncryption ||
    snapshot.enableDedup !== live.enableDedup ||
    snapshot.enableVersioning !== live.enableVersioning ||
    snapshot.preserveMetadata !== live.preserveMetadata
  );
}

/**
 * Whether the run's artifact is encrypted for download/display purposes: a
 * `.age` artifact, or a deduplicated manifest whose run snapshot had
 * encryption enabled (the download returns a re-encrypted `.age` file).
 */
export function historyArtifactIsEncrypted(entry: {
  artifactPath?: string | null;
  configSnapshot?: unknown;
}): boolean {
  const artifactPath = entry.artifactPath ?? '';
  if (artifactPath.toLowerCase().endsWith('.age')) return true;
  if (!artifactPath.endsWith(CHUNK_MANIFEST_SUFFIX)) return false;
  const snapshot = parseRestoreSnapshot(entry.configSnapshot);
  return snapshot?.enableDedup === true && snapshot.enableEncryption === true;
}

export type RestoreDatabaseDefaults = {
  engine: string | null;
  client: string | null;
  container: string | null;
  host: string | null;
  port: number | null;
  user: string | null;
  /** Whether a database password is stored on the run's config (or its copy parent). */
  hasSavedPassword?: boolean;
};

/** Contract C5: defaults for the restore form, derived from the run snapshot. */
export type RestoreDefaults = {
  targetPath: string | null;
  targetServerId: string | null;
  databaseName: string | null;
  volumeName: string | null;
  configChangedSinceRun: boolean;
  /** Database connection on the target, prefilled from the run (never the password). */
  databaseConnection?: RestoreDatabaseDefaults;
};

export function restoreDefaultsFromSnapshot(
  snapshot: RestoreConfigSnapshot | null,
  config: RestoreSnapshotConfigLike
): RestoreDefaults | null {
  if (!snapshot) return null;
  const engine =
    snapshot.sourceType === 'database'
      ? snapshot.dbEngine ?? config.dbEngine ?? null
      : null;
  return {
    targetPath:
      snapshot.sourceType === 'path' && snapshot.sourceKind !== 'git'
        ? snapshot.sourcePath
        : null,
    targetServerId: snapshot.sourceKind === 'server' ? snapshot.serverId : null,
    databaseName: snapshot.sourceType === 'database' ? snapshot.dbName : null,
    volumeName: snapshot.sourceType === 'docker_volume' ? snapshot.volumeName : null,
    configChangedSinceRun: snapshotDiffersFromConfig(snapshot, config),
    ...(snapshot.sourceType === 'database' && engine && engine !== 'sqlite'
      ? {
          databaseConnection: {
            engine,
            client: snapshot.dbClient ?? config.dbClient ?? 'native',
            container: snapshot.dbContainer ?? config.dbContainer ?? null,
            host: snapshot.dbHost ?? config.dbHost ?? '127.0.0.1',
            port: snapshot.dbPort ?? config.dbPort ?? null,
            user: snapshot.dbUser ?? config.dbUser ?? null,
          },
        }
      : {}),
  };
}

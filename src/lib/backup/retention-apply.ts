import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import type { peers, servers } from '@/lib/db/schema';
import {
  cleanupS3FileRetention,
  createS3Client,
  deletePrefix,
  formatS3ArtifactPath,
  joinS3Key,
  listVersionPrefixes,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  CHUNK_STORE_DIR,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  gcChunkStore,
} from '@/lib/dedup';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
} from '@/lib/ssh';
import { cleanupRemoteOldFiles } from '@/lib/ssh/ephemeral';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';
import { expandLocalPath } from './local-paths';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  ARTIFACT_REMOVED_BY_FILE_RETENTION,
  ARTIFACT_REMOVED_BY_SMART_RETENTION,
  ARTIFACT_REMOVED_BY_VERSION_RETENTION,
  markArtifactsRemoved,
} from './artifact-retention';
import {
  shouldPruneVersions,
  versionRetentionPolicyFromConfig,
  type VersionRetentionConfig,
  type VersionRetentionInput,
} from './gfs-retention';
import { getAppTimezone } from '@/lib/settings/timezone';
import {
  selectFilesToDelete,
  type RetentionAgeUnit,
} from './file-retention';
import { buildFileRetentionLog, buildPeerRetentionLog } from './log-format';
import { normalizeS3Prefix } from './destination';
import { cleanupRemoteVersionDirs } from './remote-version-dirs';
import { listLocalArtifactFiles } from './retention-list';
import {
  cleanupLocalVersionDirs,
  selectVersionDirNamesToDeleteByPolicy,
} from './version-dirs';

type PeerRow = typeof peers.$inferSelect;
type ServerRow = typeof servers.$inferSelect;

export type RetentionConfig = VersionRetentionConfig & {
  id: string;
  destinationKind?: string | null;
  destinationPath: string;
  enableDedup?: boolean | null;
  enableVersioning?: boolean | null;
  versionsToKeep?: number | null;
  enableFileRetention?: boolean | null;
  retentionMaxAge?: number | null;
  retentionMaxAgeUnit?: string | null;
  retentionMinKeep?: number | null;
  destinationServer?: ServerRow | null;
  destinationPeer?: PeerRow | null;
};

export type RetentionResult = {
  fileRetentionLog: string;
  /** The session opened for remote retention (caller disposes it). */
  destSsh: SshSession | null;
};

/** Delete S3 version prefixes outside the retention policy; returns deleted s3:// artifact paths. */
async function cleanupS3VersionPrefixes(
  profile: S3ProfileConfig,
  basePrefix: string,
  retention: VersionRetentionInput,
  protectedPrefix?: string | null,
  timeZone?: string
): Promise<string[]> {
  const versions = await listVersionPrefixes(profile, basePrefix);
  const byName = new Map(versions.map((version) => [version.name, version]));
  const normalizedProtected = protectedPrefix
    ? normalizeS3Prefix(protectedPrefix)
    : null;
  const protectedNames = normalizedProtected
    ? versions
        .filter((version) => normalizeS3Prefix(version.prefix) === normalizedProtected)
        .map((version) => version.name)
    : [];
  const toDelete = selectVersionDirNamesToDeleteByPolicy(
    versions.map((version) => ({ name: version.name, time: version.lastModifiedMs })),
    retention,
    { protectedNames, timeZone }
  )
    .map((name) => byName.get(name))
    .filter((version): version is NonNullable<typeof version> => Boolean(version));

  const deleted: string[] = [];
  for (const version of toDelete) {
    await deletePrefix(profile, version.prefix);
    deleted.push(formatS3ArtifactPath(profile.bucket, version.prefix));
  }
  return deleted;
}

async function cleanupOldFiles(
  destinationPath: string,
  maxAge: number,
  unit: RetentionAgeUnit,
  minKeep: number
): Promise<string[]> {
  try {
    const expandedDir = expandLocalPath(destinationPath);
    const listing = await listLocalArtifactFiles(destinationPath);
    if (!listing.exists) {
      console.log(`Directory does not exist, skipping file retention: ${expandedDir}`);
      return [];
    }

    const toDelete = selectFilesToDelete(listing.files, { maxAge, unit, minKeep });

    for (const name of toDelete) {
      console.log(`Deleting old backup file (retention): ${name}`);
      await fs.unlink(path.join(expandedDir, name));
    }

    return toDelete;
  } catch (error) {
    console.error(`Error cleaning up old backup files: ${error}`);
    return [];
  }
}

const CHUNK_GC_MIN_AGE_MS = 60 * 60 * 1000;
const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";';

function formatGcBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function normalizeServerRow(row: ServerRow) {
  return {
    ...row,
    password: row.password || null,
    privateKey: row.privateKey || null,
    sshKeyId: row.sshKeyId || null,
    systemKeyPath: row.systemKeyPath || null,
  };
}

async function localChunkStoreExists(baseDir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(baseDir, CHUNK_STORE_DIR));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function remoteChunkStoreExists(
  ssh: SshSession,
  storeDir: string
): Promise<boolean> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} if [ -d ${remotePathShellWord(storeDir)} ]; then echo present; fi`
  );
  return result.code === 0 && result.stdout.trim() === 'present';
}

async function s3ChunkStoreExists(
  profile: S3ProfileConfig,
  basePrefix: string
): Promise<boolean> {
  const storePrefix = joinS3Key(basePrefix, CHUNK_STORE_DIR);
  const client = await createS3Client(profile);
  try {
    const result = await client.send(
      new ListObjectsV2Command({
        Bucket: profile.bucket,
        Prefix: `${storePrefix}/`,
        MaxKeys: 1,
      })
    );
    return (result.Contents?.length ?? 0) > 0 || (result.CommonPrefixes?.length ?? 0) > 0;
  } finally {
    client.destroy();
  }
}

function formatChunkGcLine(result: Awaited<ReturnType<typeof gcChunkStore>>): string {
  if (result.skipped) {
    return `Chunk GC: skipped — ${result.reason ?? 'unknown reason'}`;
  }
  // Quiet when there was nothing to collect: a line on every run is noise.
  if (result.deleted === 0) return '';
  return `Chunk GC: removed ${result.deleted} unreferenced chunks (${formatGcBytes(result.deletedBytes)})`;
}

/**
 * Best-effort chunk garbage collection after retention. Runs when dedup is
 * enabled or when the destination already has a chunk store (e.g. a config
 * switched off dedup later). Never throws: any failure is a warning log line.
 */
async function runDestinationChunkGc(options: {
  config: RetentionConfig;
  destinationKind: string;
  destSsh: SshSession | null;
  s3DestProfile?: S3ProfileConfig | null;
}): Promise<{ log: string; destSsh: SshSession | null }> {
  const { config, destinationKind } = options;
  let destSsh = options.destSsh;
  const dedupEnabled = Boolean(config.enableDedup);
  let cleanupIdentity: (() => Promise<void>) | undefined;
  try {
    if (destinationKind === 'local') {
      const baseDir = expandLocalPath(config.destinationPath);
      if (!dedupEnabled && !(await localChunkStoreExists(baseDir))) {
        return { log: '', destSsh };
      }
      const store = createLocalChunkStore({ baseDir });
      const result = await gcChunkStore({ store, minAgeMs: CHUNK_GC_MIN_AGE_MS });
      return { log: formatChunkGcLine(result), destSsh };
    }

    if (destinationKind === 'server') {
      const basePath = config.destinationPath.replace(/\/+$/, '') || '/';
      if (!config.destinationServer && !destSsh) {
        return {
          log: dedupEnabled ? 'Chunk GC: skipped — destination server is missing' : '',
          destSsh,
        };
      }
      if (!destSsh) {
        if (!config.destinationServer) return { log: '', destSsh };
        destSsh = await connectToServer(config.destinationServer);
      }
      const storeDir =
        basePath === '/' ? `/${CHUNK_STORE_DIR}` : `${basePath}/${CHUNK_STORE_DIR}`;
      if (!dedupEnabled && !(await remoteChunkStoreExists(destSsh, storeDir))) {
        return { log: '', destSsh };
      }
      if (!config.destinationServer) {
        return { log: '', destSsh };
      }
      const serverConfig = normalizeServerRow(config.destinationServer);
      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      const store = createSshChunkStore({
        session: destSsh,
        basePath,
        commandTarget: {
          username: serverConfig.username,
          host: serverConfig.host,
          port: serverConfig.port,
          identityKeyPath: identity.path,
        },
      });
      const result = await gcChunkStore({ store, minAgeMs: CHUNK_GC_MIN_AGE_MS });
      return { log: formatChunkGcLine(result), destSsh };
    }

    if (destinationKind === 's3') {
      const profile = options.s3DestProfile;
      if (!profile) {
        return {
          log: dedupEnabled ? 'Chunk GC: skipped — S3 profile is missing' : '',
          destSsh,
        };
      }
      const basePrefix = normalizeS3Prefix(config.destinationPath);
      if (!dedupEnabled && !(await s3ChunkStoreExists(profile, basePrefix))) {
        return { log: '', destSsh };
      }
      const store = createS3ChunkStore({ profile, prefix: basePrefix });
      const result = await gcChunkStore({ store, minAgeMs: CHUNK_GC_MIN_AGE_MS });
      return { log: formatChunkGcLine(result), destSsh };
    }

    return { log: '', destSsh };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Chunk GC failed for ${config.id}: ${message}`);
    return { log: `Chunk GC warning: ${message}`, destSsh };
  } finally {
    await cleanupIdentity?.().catch(() => {});
  }
}

/**
 * Apply version or file retention to the destination a run just wrote.
 * Shared by normal runs and linked copies (each copy owns its retention).
 */
export async function applyDestinationRetention(options: {
  config: RetentionConfig;
  localDestination?: string | null;
  remoteDestination?: string | null;
  s3DestProfile?: S3ProfileConfig | null;
  s3DestinationPrefix?: string | null;
  destSsh?: SshSession | null;
  artifactPath: string;
  /** An unchanged-upload skip points at an older version: protect it. */
  uploadSkipped?: boolean;
}): Promise<RetentionResult> {
  const { config } = options;
  const destinationKind = config.destinationKind || 'local';
  let destSsh = options.destSsh ?? null;
  let fileRetentionLog = '';
  // Count ("keep last N") and smart (daily/weekly/monthly) share one policy
  // object and one deletion path; the mode only changes which versions survive.
  const versionRetention = versionRetentionPolicyFromConfig(config);
  const pruneVersions = shouldPruneVersions(config);
  const versionRemovalReason =
    versionRetention.mode === 'gfs'
      ? ARTIFACT_REMOVED_BY_SMART_RETENTION
      : ARTIFACT_REMOVED_BY_VERSION_RETENTION;
  // GFS calendar boundaries follow the app timezone (version folder names are
  // wall-clock stamps); count mode does not need it.
  const retentionTimeZone =
    pruneVersions && versionRetention.mode === 'gfs' ? await getAppTimezone() : undefined;

  if (destinationKind === 'local' && options.localDestination) {
    if (pruneVersions) {
      const baseDir = path.dirname(options.localDestination);
      const deleted = await cleanupLocalVersionDirs(baseDir, versionRetention, {
        protectedNames: [path.basename(options.localDestination)],
        timeZone: retentionTimeZone,
      });
      if (deleted.length > 0) {
        await markArtifactsRemoved(config.id, deleted, versionRemovalReason);
      }
    }
    if (
      !config.enableVersioning &&
      config.enableFileRetention &&
      config.retentionMaxAge &&
      config.retentionMinKeep
    ) {
      const deletedFiles = await cleanupOldFiles(
        config.destinationPath,
        config.retentionMaxAge,
        (config.retentionMaxAgeUnit || 'days') as RetentionAgeUnit,
        config.retentionMinKeep
      );
      if (deletedFiles.length > 0) {
        const destinationDir = expandLocalPath(config.destinationPath);
        await markArtifactsRemoved(
          config.id,
          deletedFiles.map((name) => path.join(destinationDir, name)),
          ARTIFACT_REMOVED_BY_FILE_RETENTION
        );
      }
      fileRetentionLog = buildFileRetentionLog(deletedFiles);
    }
  } else if (destinationKind === 'server' && options.remoteDestination) {
    if (!destSsh) {
      if (!config.destinationServer) {
        return { fileRetentionLog, destSsh };
      }
      destSsh = await connectToServer(config.destinationServer);
    }
    if (pruneVersions) {
      const baseDir = path.posix.dirname(options.remoteDestination);
      const deleted = await cleanupRemoteVersionDirs(
        destSsh,
        baseDir,
        versionRetention,
        [path.posix.basename(options.remoteDestination)],
        retentionTimeZone
      );
      if (deleted.length > 0) {
        await markArtifactsRemoved(config.id, deleted, versionRemovalReason);
      }
    }
    if (
      !config.enableVersioning &&
      config.enableFileRetention &&
      config.retentionMaxAge &&
      config.retentionMinKeep
    ) {
      const deleted = await cleanupRemoteOldFiles(
        destSsh,
        config.destinationPath,
        config.retentionMaxAge,
        (config.retentionMaxAgeUnit || 'days') as RetentionAgeUnit,
        config.retentionMinKeep
      );
      if (deleted.length > 0) {
        const destinationDir = config.destinationPath.replace(/\/+$/, '');
        await markArtifactsRemoved(
          config.id,
          deleted.map((name) => `${destinationDir}/${name}`),
          ARTIFACT_REMOVED_BY_FILE_RETENTION
        );
      }
      fileRetentionLog = buildFileRetentionLog(deleted);
    }
  } else if (destinationKind === 's3' && options.s3DestProfile) {
    const profile = options.s3DestProfile;
    const basePrefix = normalizeS3Prefix(config.destinationPath);
    if (pruneVersions) {
      // A skipped upload points at an earlier version: protect that one.
      const bucketRoot = `s3://${profile.bucket}/`;
      const protectedS3Prefix =
        options.uploadSkipped && options.artifactPath.startsWith(bucketRoot)
          ? path.posix.dirname(options.artifactPath.slice(bucketRoot.length))
          : options.s3DestinationPrefix;
      const deleted = await cleanupS3VersionPrefixes(
        profile,
        basePrefix,
        versionRetention,
        protectedS3Prefix,
        retentionTimeZone
      );
      if (deleted.length > 0) {
        await markArtifactsRemoved(config.id, deleted, versionRemovalReason);
        fileRetentionLog = buildFileRetentionLog(
          deleted.map((artifact) => path.posix.basename(artifact))
        );
      }
    }
    if (
      !config.enableVersioning &&
      config.enableFileRetention &&
      config.retentionMaxAge &&
      config.retentionMinKeep
    ) {
      const cleaned = await cleanupS3FileRetention(profile, basePrefix, {
        maxAge: config.retentionMaxAge,
        unit: (config.retentionMaxAgeUnit || 'days') as 'days' | 'months',
        minKeep: config.retentionMinKeep,
      });
      if (cleaned.names.length > 0) {
        await markArtifactsRemoved(
          config.id,
          cleaned.names.map((name) =>
            formatS3ArtifactPath(profile.bucket, joinS3Key(basePrefix, name))
          ),
          ARTIFACT_REMOVED_BY_FILE_RETENTION
        );
      }
      fileRetentionLog = buildFileRetentionLog(cleaned.names);
    }
  } else if (destinationKind === 'peer' && config.destinationPeer) {
    try {
      const parsedCurrent = options.artifactPath.match(/^peer:\/\/([^/]+)\/(.+)$/);
      const extraObjects =
        parsedCurrent?.[2] && !parsedCurrent[2].includes('..')
          ? [{ key: parsedCurrent[2], mtimeMs: Date.now() }]
          : [];
      const { applyPeerDestinationRetention } = await import('@/lib/peer/retention');
      const cleaned = await applyPeerDestinationRetention({
        configId: config.id,
        peer: config.destinationPeer,
        destinationPath: config.destinationPath,
        enableVersioning: Boolean(config.enableVersioning),
        versionRetention: pruneVersions ? versionRetention : undefined,
        timeZone: retentionTimeZone,
        versionsToKeep: config.versionsToKeep,
        enableFileRetention: config.enableFileRetention,
        retentionMaxAge: config.retentionMaxAge,
        retentionMaxAgeUnit: (config.retentionMaxAgeUnit || 'days') as 'days' | 'months',
        retentionMinKeep: config.retentionMinKeep,
        extraObjects,
      });
      fileRetentionLog = buildPeerRetentionLog(cleaned.keys);
    } catch (error) {
      console.error(`Peer retention failed: ${error}`);
    }
  }

  if (
    destinationKind === 'local' ||
    destinationKind === 'server' ||
    destinationKind === 's3'
  ) {
    const gc = await runDestinationChunkGc({
      config,
      destinationKind,
      destSsh,
      s3DestProfile: options.s3DestProfile,
    });
    destSsh = gc.destSsh;
    if (gc.log) {
      fileRetentionLog = [fileRetentionLog, gc.log].filter(Boolean).join('\n');
    }
  }

  return { fileRetentionLog, destSsh };
}

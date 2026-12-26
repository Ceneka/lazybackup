import type { peers, servers } from '@/lib/db/schema';
import { formatChunkGcStreak, recordChunkGcOutcome } from './chunk-gc-skips';
import {
  cleanupS3FileRetention,
  deletePrefix,
  formatS3ArtifactPath,
  joinS3Key,
  listVersionPrefixes,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  assertSafeManifestRelPath,
  createIndexCachedChunkStore,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  gcChunkStore,
  IndexCachedChunkStore,
  type GcChunkStoreOptions,
} from '@/lib/dedup';
import { createPeerChunkStore } from './dedup-peer-store';
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
} from '@/lib/ssh';
import { cleanupRemoteOldFiles } from '@/lib/ssh/ephemeral';
import type { SshSession } from '@/lib/ssh/session';
import { expandLocalPath } from './local-paths';
import { automationHold } from '@/lib/recovery/pause';
import { isRestoreTestActive } from './concurrent-run';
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
}

const CHUNK_GC_MIN_AGE_MS = 60 * 60 * 1000;

function formatGcBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatRetentionFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const detail = message.replace(/\s+/g, ' ').trim() || 'unknown error';
  return `Retention failed: ${detail}`;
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

function formatChunkGcLine(result: Awaited<ReturnType<typeof gcChunkStore>>): string {
  if (result.skipped) {
    return `Chunk GC: skipped — ${result.reason ?? 'unknown reason'}`;
  }
  const parts: string[] = [];
  if (result.deletedPacks > 0 || result.deletedIndexes > 0) {
    parts.push(
      `removed ${result.deletedPacks} pack(s) and ${result.deletedIndexes} index(es) (${formatGcBytes(result.deletedBytes)})`
    );
  }
  if (result.repackedPacks > 0 || result.repackWrittenPacks > 0) {
    parts.push(
      `repacked ${result.repackedPacks} pack(s) into ${result.repackWrittenPacks} (${formatGcBytes(result.repackedBytes)})`
    );
  }
  if (result.repackSkippedReason) {
    parts.push(`repack skipped — ${result.repackSkippedReason}`);
  }
  // Quiet when there was nothing to collect or repack: a line on every run is noise.
  if (parts.length === 0) return '';
  return `Chunk GC: ${parts.join('; ')}`;
}

function gcSkipReason(result: Awaited<ReturnType<typeof gcChunkStore>>): string | null {
  return result.skipped ? (result.reason ?? 'unknown reason') : null;
}

function joinGcLines(...lines: string[]): string {
  return lines.filter(Boolean).join('\n');
}

/**
 * Remote (S3/SSH) GC: index cache counters plus how many manifests GC took
 * from the local manifest cache vs downloaded (and their bytes).
 */
function formatGcCacheLine(store: IndexCachedChunkStore): string {
  const stats = store.indexCacheStats();
  if (stats.listed === 0 && stats.manifestReads === 0 && stats.manifestCached === 0) return '';
  const cache = store.indexCacheLogLine().replace(/^Index cache: /, '');
  const extras: string[] = [];
  if (stats.manifestPruned > 0) extras.push(`${stats.manifestPruned} pruned`);
  if (stats.manifestHealed > 0) extras.push(`${stats.manifestHealed} re-read after a bad cached copy`);
  const extra = extras.length > 0 ? `, ${extras.join(', ')}` : '';
  return (
    `Chunk GC index cache: ${cache}; manifests read: ${stats.manifestReads} downloaded ` +
    `(${formatGcBytes(stats.manifestBytes)}), ${stats.manifestCached} from cache ` +
    `(${formatGcBytes(stats.manifestCachedBytes)} not downloaded${extra})`
  );
}

/** GC options shared by local/server/S3: identities are resolved lazily only when `.idx.age` exists. */
function chunkStoreGcOptions(store: GcChunkStoreOptions['store']): GcChunkStoreOptions {
  return {
    store,
    minAgeMs: CHUNK_GC_MIN_AGE_MS,
    identities: () => requireDecryptIdentities(),
    recipients: () => requireEncryptRecipients(),
  };
}

/**
 * Best-effort chunk garbage collection after retention. Runs only when dedup
 * is enabled or the caller passed `dedupHistoryUsed` (the config has history
 * runs that used dedup, e.g. after switching dedup off); destinations that
 * never used dedup are never probed or touched. Never throws.
 */
async function runDestinationChunkGc(options: {
  config: RetentionConfig;
  destinationKind: string;
  destSsh: SshSession | null;
  s3DestProfile?: S3ProfileConfig | null;
  dedupHistoryUsed?: boolean;
  historyId?: string | null;
  /** Current run's manifest (not yet in history when retention runs). */
  peerExtraManifests?: string[];
}): Promise<{
  log: string;
  destSsh: SshSession | null;
  /** Why GC did not run; null when it did, undefined when there was nothing to do. */
  skipReason?: string | null;
}> {
  const { config, destinationKind } = options;
  let destSsh = options.destSsh;
  const shouldGc = Boolean(config.enableDedup) || Boolean(options.dedupHistoryUsed);
  if (!shouldGc) return { log: '', destSsh };
  let cleanupIdentity: (() => Promise<void>) | undefined;
  try {
    if (destinationKind === 'local') {
      const baseDir = expandLocalPath(config.destinationPath);
      const store = createLocalChunkStore({ baseDir });
      try {
        const result = await gcChunkStore(chunkStoreGcOptions(store));
        return { log: formatChunkGcLine(result), destSsh, skipReason: gcSkipReason(result) };
      } finally {
        await store.dispose().catch(() => {});
      }
    }

    if (destinationKind === 'server') {
      const basePath = config.destinationPath.replace(/\/+$/, '') || '/';
      if (!config.destinationServer) {
        return {
          log: 'Chunk GC: skipped — destination server is missing',
          destSsh,
        };
      }
      if (!destSsh) {
        destSsh = await connectToServer(config.destinationServer);
      }
      const serverConfig = normalizeServerRow(config.destinationServer);
      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      const store = createIndexCachedChunkStore(
        createSshChunkStore({
          session: destSsh,
          basePath,
          commandTarget: {
            username: serverConfig.username,
            host: serverConfig.host,
            port: serverConfig.port,
            identityKeyPath: identity.path,
          },
        }),
        {
          configId: config.id,
          identity: {
            kind: 'ssh',
            serverId: serverConfig.id,
            host: serverConfig.host,
            port: serverConfig.port,
            basePath,
          },
        }
      );
      try {
        const result = await gcChunkStore(chunkStoreGcOptions(store));
        return {
          log: joinGcLines(formatChunkGcLine(result), formatGcCacheLine(store)),
          destSsh,
          skipReason: gcSkipReason(result),
        };
      } finally {
        await store.dispose().catch(() => {});
      }
    }

    if (destinationKind === 's3') {
      const profile = options.s3DestProfile;
      if (!profile) {
        return {
          log: 'Chunk GC: skipped — S3 profile is missing',
          destSsh,
        };
      }
      const basePrefix = normalizeS3Prefix(config.destinationPath);
      const store = createIndexCachedChunkStore(
        createS3ChunkStore({ profile, prefix: basePrefix }),
        {
          configId: config.id,
          identity: {
            kind: 's3',
            endpoint: profile.endpoint,
            region: profile.region,
            bucket: profile.bucket,
            prefix: basePrefix,
          },
        }
      );
      try {
        const result = await gcChunkStore(chunkStoreGcOptions(store));
        return {
          log: joinGcLines(formatChunkGcLine(result), formatGcCacheLine(store)),
          destSsh,
          skipReason: gcSkipReason(result),
        };
      } finally {
        await store.dispose().catch(() => {});
      }
    }

    if (destinationKind === 'peer') {
      const peer = config.destinationPeer;
      if (!peer) {
        return {
          log: 'Chunk GC: skipped — destination peer is missing',
          destSsh,
        };
      }
      const base = normalizeS3Prefix(config.destinationPath);
      const identities = await requireDecryptIdentities();
      const store = createPeerChunkStore({
        peer,
        base,
        historyId: options.historyId ?? '',
        configId: config.id,
        identities,
        extraManifests: options.peerExtraManifests ?? [],
      });
      try {
        // Repacking would require recalling old packs from the friend; peer
        // GC only deletes dead packs/indexes.
        const result = await gcChunkStore({
          ...chunkStoreGcOptions(store),
          repack: false,
        });
        return { log: formatChunkGcLine(result), destSsh, skipReason: gcSkipReason(result) };
      } finally {
        await store.dispose().catch(() => {});
      }
    }

    return { log: '', destSsh };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Chunk GC failed for ${config.id}: ${message}`);
    return { log: `Chunk GC warning: ${message}`, destSsh, skipReason: message };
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
  /** The config has at least one history run whose snapshot enabled dedup. */
  dedupHistoryUsed?: boolean;
  /** Current run history id (peer GC store context). */
  historyId?: string | null;
}): Promise<RetentionResult> {
  const { config } = options;
  const destinationKind = config.destinationKind || 'local';
  let destSsh = options.destSsh ?? null;
  let fileRetentionLog = '';
  // A restore test is reading the destination right now: deleting versions,
  // files or dedup packs underneath it would corrupt the test (or make it fail
  // falsely). Skip retention and GC for this run; the next run applies them.
  if (isRestoreTestActive(config.id)) {
    return {
      fileRetentionLog:
        'Retention skipped: a restore test is reading this backup; the next run applies it',
      destSsh,
    };
  }
  const hold = automationHold();
  if (hold) {
    return {
      fileRetentionLog: `Retention skipped: ${hold}. The next run after that applies it`,
      destSsh,
    };
  }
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

  try {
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
    }
  } catch (error) {
    // Retention runs after the artifact landed: a failure must never fail the
    // run (a retry would land yet another copy), but it must be visible in the
    // run log for every destination backend.
    console.error(`Retention failed for backup ${config.id}: ${error}`);
    fileRetentionLog = [fileRetentionLog, formatRetentionFailure(error)]
      .filter(Boolean)
      .join('\n');
  }

  let peerExtraManifests: string[] | undefined;
  if (destinationKind === 'peer' && config.destinationPeer) {
    const base = normalizeS3Prefix(config.destinationPath);
    const parsed = /^peer:\/\/([^/]+)\/(.+)$/.exec(options.artifactPath);
    if (parsed?.[1] === config.destinationPeer.id && parsed[2]) {
      const prefix = base ? `${base}/` : '';
      if (parsed[2].startsWith(prefix)) {
        const relPath = parsed[2].slice(prefix.length);
        if (relPath && relPath.split('/').length <= 2) {
          try {
            assertSafeManifestRelPath(relPath);
            peerExtraManifests = [relPath];
          } catch {
            // Current artifact is not a chunk manifest.
          }
        }
      }
    }
  }

  if (
    destinationKind === 'local' ||
    destinationKind === 'server' ||
    destinationKind === 's3' ||
    destinationKind === 'peer'
  ) {
    const gc = await runDestinationChunkGc({
      config,
      destinationKind,
      destSsh,
      s3DestProfile: options.s3DestProfile,
      dedupHistoryUsed: options.dedupHistoryUsed,
      historyId: options.historyId,
      peerExtraManifests,
    });
    destSsh = gc.destSsh;
    const gcStreak =
      gc.skipReason === undefined
        ? null
        : await recordChunkGcOutcome(config.id, gc.skipReason);
    fileRetentionLog = [fileRetentionLog, gc.log, formatChunkGcStreak(gcStreak)]
      .filter(Boolean)
      .join('\n');
  }

  return { fileRetentionLog, destSsh };
}

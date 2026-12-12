import type { peers, servers } from '@/lib/db/schema';
import {
  cleanupS3FileRetention,
  deletePrefix,
  formatS3ArtifactPath,
  joinS3Key,
  listVersionPrefixes,
  type S3ProfileConfig,
} from '@/lib/s3';
import { connectToServer } from '@/lib/ssh';
import { cleanupRemoteOldFiles } from '@/lib/ssh/ephemeral';
import type { SshSession } from '@/lib/ssh/session';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  ARTIFACT_REMOVED_BY_FILE_RETENTION,
  ARTIFACT_REMOVED_BY_VERSION_RETENTION,
  markArtifactsRemoved,
} from './artifact-retention';
import {
  isBackupArtifactFileName,
  selectFilesToDelete,
  type RetentionAgeUnit,
} from './file-retention';
import { buildFileRetentionLog, buildPeerRetentionLog } from './log-format';
import { normalizeS3Prefix } from './destination';
import { cleanupRemoteVersionDirs } from './remote-version-dirs';
import {
  cleanupLocalVersionDirs,
  selectVersionDirNamesToDelete,
} from './version-dirs';

type PeerRow = typeof peers.$inferSelect;
type ServerRow = typeof servers.$inferSelect;

/** `~` → HOME for comparing/cleaning local destination paths. */
function expandHome(value: string): string {
  if (!value.startsWith('~')) return value;
  return value.replace('~', process.env.HOME || os.homedir());
}

export type RetentionConfig = {
  id: string;
  destinationKind?: string | null;
  destinationPath: string;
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

/** Delete S3 version prefixes beyond `keep`; returns deleted s3:// artifact paths. */
async function cleanupS3VersionPrefixes(
  profile: S3ProfileConfig,
  basePrefix: string,
  versionsToKeep: number,
  protectedPrefix?: string | null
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
  const toDelete = selectVersionDirNamesToDelete(
    versions.map((version) => version.name),
    versionsToKeep,
    protectedNames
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
    const expandedDir = path.resolve(expandHome(destinationPath));

    if (!(await fs.access(expandedDir).then(() => true).catch(() => false))) {
      console.log(`Directory does not exist, skipping file retention: ${expandedDir}`);
      return [];
    }

    const entries = await fs.readdir(expandedDir, { withFileTypes: true });
    const files: { name: string; mtimeMs: number }[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const stat = await fs.stat(path.join(expandedDir, entry.name));
      files.push({ name: entry.name, mtimeMs: stat.mtimeMs });
    }

    const toDelete = selectFilesToDelete(
      files.filter((file) => isBackupArtifactFileName(file.name)),
      { maxAge, unit, minKeep }
    );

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

  if (destinationKind === 'local' && options.localDestination) {
    if (config.enableVersioning && config.versionsToKeep) {
      const baseDir = path.dirname(options.localDestination);
      const deleted = await cleanupLocalVersionDirs(baseDir, config.versionsToKeep, {
        protectedNames: [path.basename(options.localDestination)],
      });
      if (deleted.length > 0) {
        await markArtifactsRemoved(
          config.id,
          deleted,
          ARTIFACT_REMOVED_BY_VERSION_RETENTION
        );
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
        const destinationDir = path.resolve(expandHome(config.destinationPath));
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
    if (config.enableVersioning && config.versionsToKeep) {
      const baseDir = path.posix.dirname(options.remoteDestination);
      const deleted = await cleanupRemoteVersionDirs(
        destSsh,
        baseDir,
        config.versionsToKeep,
        [path.posix.basename(options.remoteDestination)]
      );
      if (deleted.length > 0) {
        await markArtifactsRemoved(
          config.id,
          deleted,
          ARTIFACT_REMOVED_BY_VERSION_RETENTION
        );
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
    if (config.enableVersioning && config.versionsToKeep) {
      // A skipped upload points at an earlier version: protect that one.
      const bucketRoot = `s3://${profile.bucket}/`;
      const protectedS3Prefix =
        options.uploadSkipped && options.artifactPath.startsWith(bucketRoot)
          ? path.posix.dirname(options.artifactPath.slice(bucketRoot.length))
          : options.s3DestinationPrefix;
      const deleted = await cleanupS3VersionPrefixes(
        profile,
        basePrefix,
        config.versionsToKeep,
        protectedS3Prefix
      );
      if (deleted.length > 0) {
        await markArtifactsRemoved(
          config.id,
          deleted,
          ARTIFACT_REMOVED_BY_VERSION_RETENTION
        );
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

  return { fileRetentionLog, destSsh };
}

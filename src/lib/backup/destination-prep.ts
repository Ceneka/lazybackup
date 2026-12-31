import { db } from '@/lib/db';
import { backupHistory, type peers, type s3Profiles, type servers } from '@/lib/db/schema';
import { connectToServer, getBackupTransportCapabilities, type ConnectToServerOptions } from '@/lib/ssh';
import { ensureRemoteDirectory } from '@/lib/ssh/ephemeral';
import { assertNotRestrictedShell } from '@/lib/ssh/restricted-shell';
import type { SshSession } from '@/lib/ssh/session';
import {
  formatS3ArtifactPath,
  joinS3Key,
  listObjectsUnderPrefix,
  type S3ProfileConfig,
} from '@/lib/s3';
import { eq } from 'drizzle-orm';
import * as fs from 'fs/promises';
import * as path from 'path';
import { normalizeS3Prefix } from './destination';
import { assertLocalDestinationPath } from './local-paths';
import { createUniqueRemoteVersionDir } from './remote-version-dirs';
import { createUniqueLocalVersionDir, formatVersionDirName } from './version-dirs';
import { clearVersionPaths, recordVersionPath } from './version-folders';
import { removeLocalVersionDirs, removeRemoteVersionDirs } from './version-removal';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

export function toS3ProfileConfig(row: S3ProfileRow): S3ProfileConfig {
  return {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.accessKeyId,
    secretAccessKey: row.secretAccessKey,
    forcePathStyle: row.forcePathStyle ?? true,
    allowPrivateEndpoint: row.allowPrivateEndpoint ?? false,
  };
}

export async function createUniqueS3VersionPrefix(
  profile: S3ProfileConfig,
  basePrefix: string,
  timestamp: string
): Promise<string> {
  for (let ordinal = 1; ordinal <= 10_000; ordinal += 1) {
    const candidate = joinS3Key(basePrefix, formatVersionDirName(timestamp, ordinal));
    const objects = await listObjectsUnderPrefix(profile, candidate);
    if (objects.length === 0) return candidate;
  }
  throw new Error(`Could not allocate a unique S3 version prefix for ${timestamp}`);
}

export async function createUniquePeerVersionPrefix(
  configId: string,
  basePrefix: string,
  timestamp: string
): Promise<string> {
  const rows = await db.query.backupHistory.findMany({
    where: eq(backupHistory.configId, configId),
    columns: { artifactPath: true },
  });
  const existing = rows
    .map((row) => row.artifactPath)
    .filter((value): value is string => Boolean(value));

  for (let ordinal = 1; ordinal <= 10_000; ordinal += 1) {
    const name = formatVersionDirName(timestamp, ordinal);
    const candidate = basePrefix ? `${basePrefix}/${name}` : name;
    if (!existing.some((path) => path.includes(`/${candidate}/`) || path.endsWith(`/${candidate}`))) {
      return candidate;
    }
  }
  throw new Error(`Could not allocate a unique peer version prefix for ${timestamp}`);
}

export type DestinationPrepConfig = {
  id: string;
  destinationKind?: string | null;
  destinationPath: string;
  enableVersioning?: boolean | null;
  destinationServer?: ServerRow | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
};

export type PreparedDestination = {
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  localDestination: string | null;
  remoteDestination: string | null;
  s3DestProfile: S3ProfileConfig | null;
  s3DestinationPrefix: string | null;
  peerPrefix: string | null;
  destSsh: SshSession | null;
  /**
   * Removes the version folder allocated for a run that never landed, so a
   * failed run cannot consume a retention slot. Throws when it could not;
   * call it through `runFailedVersionCleanup` to get a log line instead.
   */
  failedVersionCleanup: (() => Promise<void>) | null;
};

/** Remove one version folder/prefix (rename first, so no partial keeps its name). */
export async function removeVersionFolder(
  target:
    | { kind: 'local'; path: string }
    | { kind: 'server'; path: string; server: ServerRow }
    | { kind: 's3'; prefix: string; profile: S3ProfileConfig }
): Promise<void> {
  if (target.kind === 's3') {
    const { deletePrefix } = await import('@/lib/s3');
    await deletePrefix(target.profile, target.prefix);
    return;
  }
  let failures: string[];
  if (target.kind === 'local') {
    const names = [path.basename(target.path)];
    ({ failures } = await removeLocalVersionDirs(path.dirname(target.path), names));
  } else {
    // Always a fresh session: by the time a run failed, its own one may be
    // closed (server to server) or dead (dropped link), or its signal aborted.
    const ssh = await connectToServer(normalizeServerRow(target.server));
    try {
      ({ failures } = await removeRemoteVersionDirs(ssh, path.posix.dirname(target.path), [
        path.posix.basename(target.path),
      ]));
    } finally {
      ssh.dispose();
    }
  }
  if (failures.length > 0) throw new Error(failures.join('; '));
}

/** Run a failed run's cleanup; returns the log line when it did not work. */
export async function runFailedVersionCleanup(
  cleanup: (() => Promise<void>) | null
): Promise<string> {
  if (!cleanup) return '';
  try {
    await cleanup();
    return '';
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/\s+/g, ' ')
      .trim();
    console.warn(`Failed to remove partial version directory: ${reason}`);
    return `WARNING: the incomplete version folder of this run could not be removed: ${reason}. It does not count as a version, and version retention removes it after the next successful run.`;
  }
}

/**
 * Resolve and prepare a backup destination (local mkdir, remote mkdir, S3
 * prefix, peer prefix; version folder when enabled). Shared by normal runs and
 * linked copies so both allocate/clean up destinations identically.
 */
export async function prepareBackupDestination(
  config: DestinationPrepConfig,
  timestamp: string,
  options: {
    connectOptions?: ConnectToServerOptions;
    /** Run that owns the version folder, so retention can tell if it completed. */
    historyId?: string;
  } = {}
): Promise<PreparedDestination> {
  const destinationKind: 'local' | 'server' | 's3' | 'peer' =
    (config.destinationKind as 'local' | 'server' | 's3' | 'peer') || 'local';
  let localDestination: string | null = null;
  let remoteDestination: string | null = null;
  let s3DestinationPrefix: string | null = null;
  let peerPrefix: string | null = null;
  let s3DestProfile: S3ProfileConfig | null = null;
  let destSsh: SshSession | null = null;
  let failedVersionCleanup: (() => Promise<void>) | null = null;

  if (destinationKind === 'local') {
    localDestination = assertLocalDestinationPath(config.destinationPath);
    if (config.enableVersioning) {
      localDestination = await createUniqueLocalVersionDir(localDestination, timestamp);
    } else {
      await fs.mkdir(localDestination, { recursive: true });
    }
  } else if (destinationKind === 'server') {
    if (!config.destinationServer) {
      throw new Error('Destination server is missing from backup configuration');
    }
    const baseDestination = config.destinationPath.replace(/\/+$/, '') || '/';
    destSsh = await connectToServer(
      normalizeServerRow(config.destinationServer),
      options.connectOptions
    );
    try {
      const { restrictedShell } = await getBackupTransportCapabilities(destSsh);
      assertNotRestrictedShell(restrictedShell);
    } catch (error) {
      destSsh.dispose();
      throw error;
    }
    if (config.enableVersioning) {
      remoteDestination = await createUniqueRemoteVersionDir(destSsh, baseDestination, timestamp);
    } else {
      remoteDestination = baseDestination;
      await ensureRemoteDirectory(destSsh, remoteDestination);
    }
  } else if (destinationKind === 's3') {
    if (!config.destinationS3Profile) {
      throw new Error('Destination S3 profile is missing from backup configuration');
    }
    s3DestProfile = toS3ProfileConfig(config.destinationS3Profile);
    s3DestinationPrefix = normalizeS3Prefix(config.destinationPath);
    if (config.enableVersioning) {
      s3DestinationPrefix = await createUniqueS3VersionPrefix(
        s3DestProfile,
        s3DestinationPrefix,
        timestamp
      );
    }
  } else if (destinationKind === 'peer') {
    if (!config.destinationPeer) {
      throw new Error('Destination bro peer is missing from backup configuration');
    }
    peerPrefix = normalizeS3Prefix(config.destinationPath);
    if (config.enableVersioning) {
      peerPrefix = await createUniquePeerVersionPrefix(config.id, peerPrefix, timestamp);
    }
  }

  if (config.enableVersioning) {
    let versionPath: string | null = null;
    let target: Parameters<typeof removeVersionFolder>[0] | null = null;
    if (destinationKind === 'local' && localDestination) {
      versionPath = localDestination;
      target = { kind: 'local', path: localDestination };
    } else if (destinationKind === 'server' && remoteDestination) {
      versionPath = remoteDestination;
      target = { kind: 'server', path: remoteDestination, server: config.destinationServer! };
    } else if (destinationKind === 's3' && s3DestinationPrefix != null && s3DestProfile) {
      versionPath = formatS3ArtifactPath(s3DestProfile.bucket, s3DestinationPrefix);
      target = { kind: 's3', prefix: s3DestinationPrefix, profile: s3DestProfile };
    }
    if (target && versionPath) {
      const { historyId } = options;
      const folder = target;
      failedVersionCleanup = async () => {
        await removeVersionFolder(folder);
        if (historyId) await clearVersionPaths([historyId]);
      };
      if (historyId) {
        try {
          await recordVersionPath(historyId, versionPath);
        } catch (error) {
          await runFailedVersionCleanup(failedVersionCleanup);
          destSsh?.dispose();
          throw error;
        }
      }
    }
  }

  return {
    destinationKind,
    localDestination,
    remoteDestination,
    s3DestProfile,
    s3DestinationPrefix,
    peerPrefix,
    destSsh,
    failedVersionCleanup,
  };
}

function normalizeServerRow(server: ServerRow) {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

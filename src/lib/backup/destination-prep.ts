import { db } from '@/lib/db';
import { backupHistory, type peers, type s3Profiles, type servers } from '@/lib/db/schema';
import { connectToServer, type ConnectToServerOptions } from '@/lib/ssh';
import { ensureRemoteDirectory } from '@/lib/ssh/ephemeral';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';
import {
  joinS3Key,
  listObjectsUnderPrefix,
  type S3ProfileConfig,
} from '@/lib/s3';
import { eq } from 'drizzle-orm';
import * as fs from 'fs/promises';
import { normalizeS3Prefix } from './destination';
import { assertLocalDestinationPath } from './local-paths';
import { createUniqueRemoteVersionDir } from './remote-version-dirs';
import { createUniqueLocalVersionDir, formatVersionDirName } from './version-dirs';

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
   * failed run cannot consume a retention slot.
   */
  failedVersionCleanup: (() => Promise<void>) | null;
};

/**
 * Resolve and prepare a backup destination (local mkdir, remote mkdir, S3
 * prefix, peer prefix; version folder when enabled). Shared by normal runs and
 * linked copies so both allocate/clean up destinations identically.
 */
export async function prepareBackupDestination(
  config: DestinationPrepConfig,
  timestamp: string,
  options: { connectOptions?: ConnectToServerOptions } = {}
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
    if (destinationKind === 'local' && localDestination) {
      const createdDir = localDestination;
      failedVersionCleanup = async () => {
        await fs.rm(createdDir, { recursive: true, force: true });
      };
    } else if (destinationKind === 'server' && remoteDestination) {
      const createdDir = remoteDestination;
      const ssh = destSsh;
      failedVersionCleanup = async () => {
        if (!ssh) return;
        await ssh.execCommand(
          `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" rm -rf -- ${remotePathShellWord(createdDir)}`
        );
      };
    } else if (destinationKind === 's3' && s3DestinationPrefix != null && s3DestProfile) {
      const createdPrefix = s3DestinationPrefix;
      const profile = s3DestProfile;
      const { deletePrefix } = await import('@/lib/s3');
      failedVersionCleanup = async () => {
        await deletePrefix(profile, createdPrefix);
      };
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

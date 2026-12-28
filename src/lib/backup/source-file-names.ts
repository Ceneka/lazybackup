import { db } from '@/lib/db';
import { backupConfigs, backupHistory, type s3Profiles, type servers } from '@/lib/db/schema';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import * as fs from 'fs/promises';
import * as path from 'path';
import { toS3ProfileConfig } from './destination-prep';
import { isBackupArtifactFileName } from './file-retention';
import { LINKED_COPY_SOURCE_PATH } from './linked-copy';
import { expandLocalPath } from './local-paths';
import { parseRestoreSnapshot } from './restore-snapshot';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;

export type SourceNamesConfig = {
  sourceKind?: string | null;
  sourceType?: string | null;
  sourcePath?: string | null;
  copyOfConfigId?: string | null;
  server?: ServerRow | null;
  sourceS3Profile?: S3ProfileRow | null;
};

/** `ls -1A` of a directory, or the base name when the path is a file. */
export async function listRemoteEntryNames(
  ssh: {
    execCommand(command: string): Promise<{
      code?: number | null;
      stdout?: string;
      stderr?: string;
    }>;
  },
  remotePath: string
): Promise<string[]> {
  const word = remotePathShellWord(remotePath);
  const result = await ssh.execCommand(
    `export ${REMOTE_STANDARD_PATH}; ` +
      `if [ -f ${word} ]; then basename -- ${word}; else cd ${word} && ls -1A; fi`
  );
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || '').trim() || `cannot list ${remotePath}`);
  }
  return (result.stdout || '').split('\n').filter(Boolean);
}

export async function listLocalEntryNames(localPath: string): Promise<string[]> {
  const expanded = expandLocalPath(localPath);
  if ((await fs.stat(expanded)).isFile()) return [path.basename(expanded)];
  return fs.readdir(expanded);
}

async function listEntryNames(source: {
  kind: string;
  path: string;
  server?: ServerRow | null;
  s3Profile?: S3ProfileRow | null;
}): Promise<string[]> {
  if (source.kind === 'local') return listLocalEntryNames(source.path);
  if (source.kind === 's3') {
    if (!source.s3Profile) throw new Error('the source S3 profile is missing');
    const { listS3TopLevelArtifacts } = await import('@/lib/s3');
    const artifacts = await listS3TopLevelArtifacts(
      toS3ProfileConfig(source.s3Profile),
      source.path
    );
    return artifacts.map((artifact) => artifact.name);
  }
  if (!source.server) throw new Error('the source server is missing');
  const { connectToServer } = await import('@/lib/ssh');
  const ssh = await connectToServer(source.server);
  try {
    return await listRemoteEntryNames(ssh, source.path);
  } finally {
    ssh.dispose();
  }
}

/** A saved linked copy has no source of its own: read the parent's latest tree. */
async function listParentOutputNames(parentId: string): Promise<string[]> {
  const run = await db.query.backupHistory.findFirst({
    where: and(
      eq(backupHistory.configId, parentId),
      eq(backupHistory.status, 'success'),
      eq(backupHistory.artifactRemoved, false),
      isNotNull(backupHistory.artifactPath)
    ),
    orderBy: [desc(backupHistory.startTime)],
    columns: { artifactPath: true, configSnapshot: true },
  });
  const parent = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, parentId),
    with: { destinationServer: true, destinationS3Profile: true },
  });
  if (!run?.artifactPath || !parent || parent.sourceType !== 'path') return [];
  // A packed parent lands one archive, not files of the source.
  if (isBackupArtifactFileName(run.artifactPath)) return [];
  const kind =
    parseRestoreSnapshot(run.configSnapshot)?.destinationKind ?? parent.destinationKind ?? 'local';
  return listEntryNames({
    kind,
    path: kind === 's3' ? run.artifactPath.replace(/^s3:\/\/[^/]+\/?/, '') : run.artifactPath,
    server: parent.destinationServer,
    s3Profile: parent.destinationS3Profile,
  });
}

/**
 * Top-level names the source of a folder backup has right now. Age-based file
 * retention keeps these: the copy exists because the file still does, and the
 * next run would only bring it back. Other source types land archives whose
 * names have nothing to do with the source, so they list nothing.
 *
 * Throws when the source cannot be read; callers must then delete nothing.
 */
export async function listSourceFileNames(config: SourceNamesConfig): Promise<Set<string>> {
  if ((config.sourceType ?? 'path') !== 'path') return new Set();
  try {
    if (config.copyOfConfigId && config.sourcePath === LINKED_COPY_SOURCE_PATH) {
      return new Set(await listParentOutputNames(config.copyOfConfigId));
    }
    if (!config.sourcePath) return new Set();
    return new Set(
      await listEntryNames({
        kind: config.sourceKind || 'server',
        path: config.sourcePath,
        server: config.server,
        s3Profile: config.sourceS3Profile,
      })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not check which files the source still has (${message}); no old file was deleted`
    );
  }
}

/**
 * Restore of a path backup whose source was a single regular file (the
 * archive's only member is a file named after the source). The generic tree
 * helpers append `/` to the source and create the target as a directory,
 * which made rsync fail with `Not a directory`. These restore-only helpers
 * write the file to the exact target path instead: the parent directory is
 * created, never the target. Backups keep using the tree helpers unchanged.
 *
 * S3 targets: the file is uploaded as one object at the normalized target key
 * (the same key a restore of the original object prefix names).
 */
import fs from 'fs/promises';
import path from 'path';
import type { S3ProfileConfig } from '@/lib/s3';
import { normalizeS3Prefix } from './destination';
import type { SshSession } from '@/lib/ssh/session';
import {
  assertLocalRsyncMetadataSupport,
  assertRsyncMetadataCapabilities,
  buildRsyncArgv,
  formatRshArgument,
  probeRemoteRsyncCapabilities,
  remotePathShellWord,
  rsyncMetadataMissingRsyncError,
  runRsync,
  sshCliArgv,
} from '@/lib/ssh/rsync';
import { pushFileOverSsh } from '@/lib/ssh/push-file';
import { localRsyncOperand } from '@/lib/ssh/remote-operand';

const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"';

/** True when the restored tree is one regular file (single-file source). */
export async function isSingleFileRestoreTree(treePath: string): Promise<boolean> {
  const stat = await fs.lstat(treePath).catch(() => null);
  return Boolean(stat?.isFile());
}

export function targetIsDirectoryError(target: string): Error {
  return new Error(
    `Restore target ${target} is a directory, but this backup holds a single file; choose the file path to restore to`
  );
}

export type SingleFileRestoreDeps = {
  runRsync: typeof runRsync;
  pushFile: typeof pushFileOverSsh;
};

const defaultDeps: SingleFileRestoreDeps = { runRsync, pushFile: pushFileOverSsh };

/** Copy a restored single file to the exact local `target` path. */
export async function restoreSingleFileLocal(
  file: string,
  target: string,
  options?: {
    signal?: AbortSignal;
    preserveMetadata?: boolean;
    additionalOptions?: string[];
    deps?: Partial<SingleFileRestoreDeps>;
  }
): Promise<{ stdout: string; stderr: string }> {
  const deps = { ...defaultDeps, ...options?.deps };
  if (options?.preserveMetadata) await assertLocalRsyncMetadataSupport();
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isDirectory()) throw targetIsDirectoryError(target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  return deps.runRsync(
    buildRsyncArgv({
      sourcePath: file,
      destinationPath: target,
      preserveMetadata: options?.preserveMetadata,
      checksum: true,
      additionalOptions: options?.additionalOptions,
    }),
    { signal: options?.signal }
  );
}

/**
 * Push a restored single file to the exact remote `target` path: refuse when
 * the target is a directory, create its parent directory, then rsync the file
 * itself (no trailing slash), or stream it over SSH when the remote has no rsync.
 */
export async function restoreSingleFileToServer(options: {
  ssh: SshSession;
  server: { username: string; host: string; port: number };
  file: string;
  target: string;
  keyPath: string;
  rsyncAvailable: boolean;
  signal?: AbortSignal;
  preserveMetadata?: boolean;
  additionalOptions?: string[];
  /** A file already at the target keeps its mode when the server has no rsync. */
  keepExistingMode?: boolean;
  deps?: Partial<SingleFileRestoreDeps>;
}): Promise<{ stdout: string; stderr: string; method: 'rsync' | 'ssh' }> {
  const deps = { ...defaultDeps, ...options.deps };
  const serverLabel = `destination server ${options.server.username}@${options.server.host}`;
  if (options.preserveMetadata && !options.rsyncAvailable) {
    throw rsyncMetadataMissingRsyncError(serverLabel);
  }
  if (options.preserveMetadata) {
    await assertLocalRsyncMetadataSupport();
    assertRsyncMetadataCapabilities(
      await probeRemoteRsyncCapabilities(options.ssh),
      serverLabel
    );
  }
  const quoted = remotePathShellWord(options.target);
  const parent = path.posix.dirname(options.target);
  const prepared = await options.ssh.execCommand(
    `${REMOTE_STANDARD_PATH}; if [ -d ${quoted} ]; then echo LB_TARGET_IS_DIR; exit 3; fi; mkdir -p -- ${remotePathShellWord(parent)}`
  );
  if (prepared.code === 3 || (prepared.stdout || '').includes('LB_TARGET_IS_DIR')) {
    throw targetIsDirectoryError(options.target);
  }
  if (prepared.code !== 0 && prepared.code !== null && prepared.code !== undefined) {
    throw new Error(
      `Failed to create remote directory ${parent}: ${prepared.stderr || prepared.stdout}`
    );
  }
  if (options.rsyncAvailable) {
    const argv = buildRsyncArgv({
      sourcePath: options.file,
      destinationPath: await localRsyncOperand(options.server, options.target),
      rsh: formatRshArgument(
        await sshCliArgv({ port: options.server.port, keyPath: options.keyPath })
      ),
      preserveMetadata: options.preserveMetadata,
      checksum: true,
      additionalOptions: options.additionalOptions,
    });
    const result = await deps.runRsync(argv, { signal: options.signal });
    return { ...result, method: 'rsync' };
  }
  const result = await deps.pushFile({
    target: { ...options.server, identityKeyPath: options.keyPath },
    localPath: options.file,
    remotePath: options.target,
    keepExistingMode: options.keepExistingMode,
    signal: options.signal,
  });
  return { ...result, method: 'ssh' };
}

/** Normalized object key for a single-file S3 restore (refuses an empty key). */
export function singleFileS3Key(targetPath: string): string {
  // Same normalization as the directory restore's prefix.
  const key = normalizeS3Prefix(targetPath);
  if (!key) {
    throw new Error(
      'This backup holds a single file; an S3 restore needs an object key (the bucket root cannot be a file)'
    );
  }
  return key;
}

/** Upload a restored single file as the object at the normalized target key. */
export async function restoreSingleFileToS3(
  profile: S3ProfileConfig,
  file: string,
  targetPath: string,
  options: {
    signal?: AbortSignal;
    uploadFile: (
      profile: S3ProfileConfig,
      localFilePath: string,
      key: string,
      options?: { signal?: AbortSignal }
    ) => Promise<{ key: string; size: number }>;
  }
): Promise<{ key: string; size: number }> {
  const key = singleFileS3Key(targetPath);
  return options.uploadFile(profile, file, key, { signal: options.signal });
}

import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import { errorSnippet } from './error-snippet';
import { DELETING_VERSION_PREFIX, parseDeletingVersionName } from './version-names';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

export type RemoteShell = {
  execCommand(command: string): Promise<{
    code?: number | null;
    signal?: string | null;
    stdout: string;
    stderr: string;
  }>;
};

export type VersionRemovalResult = {
  /** Version paths that no longer exist as versions (renamed or deleted). */
  removed: string[];
  /** One readable reason per version that could not be fully deleted. */
  failures: string[];
};

/**
 * Called with the original version path as soon as it stopped being a version
 * (after the rename, before anything inside is deleted).
 */
export type VersionRetiredHook = (versionPath: string) => Promise<void>;

function reason(error: unknown): string {
  // Long enough for two full paths: `mv`/`rm` put the cause at the end.
  return errorSnippet(error instanceof Error ? error.message : String(error), 600) ?? 'unknown error';
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/** Give the owner access to every real directory of a tree (never through symlinks). */
async function unlockLocalDirs(dir: string): Promise<void> {
  // Directories only: unchanged files are hard-linked between versions, so
  // changing a file's mode here would also change it in versions being kept.
  const { mode } = await fs.lstat(dir);
  if ((mode & 0o700) !== 0o700) {
    await fs.chmod(dir, (mode & 0o7777) | 0o700).catch(() => {});
  }
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await unlockLocalDirs(path.join(dir, entry.name)).catch(() => {});
    }
  }
}

async function deleteLocalTree(target: string): Promise<void> {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch {
    await unlockLocalDirs(target);
    await fs.rm(target, { recursive: true, force: true });
  }
}

/** Rename a local version to a non-version name, then delete it. */
export async function removeLocalVersionDirs(
  baseDir: string,
  names: readonly string[],
  onRetired?: VersionRetiredHook
): Promise<VersionRemovalResult> {
  const result: VersionRemovalResult = { removed: [], failures: [] };
  for (const name of names) {
    const full = path.join(baseDir, name);
    try {
      let retired = path.join(baseDir, `${DELETING_VERSION_PREFIX}${name}`);
      if (await fs.lstat(retired).then(() => true, () => false)) {
        retired = `${retired}.${randomBytes(4).toString('hex')}`;
      }
      try {
        await fs.rename(full, retired);
      } catch (error) {
        if (!isMissing(error)) throw error;
        // Already gone: nothing to delete, but it is no longer a version.
        result.removed.push(full);
        await onRetired?.(full);
        continue;
      }
      result.removed.push(full);
      await onRetired?.(full);
      await deleteLocalTree(retired);
    } catch (error) {
      result.failures.push(`could not delete version ${name}: ${reason(error)}`);
    }
  }
  return result;
}

/** Retry `.deleting-*` folders an earlier pass could not finish. */
export async function sweepLocalDeletingVersions(baseDir: string): Promise<string[]> {
  const failures: string[] = [];
  const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !parseDeletingVersionName(entry.name)) continue;
    try {
      await deleteLocalTree(path.join(baseDir, entry.name));
    } catch (error) {
      failures.push(`could not delete ${entry.name}: ${reason(error)}`);
    }
  }
  return failures;
}

const REMOTE_PATH_EXPORT = `export ${REMOTE_STANDARD_PATH};`;

function joinRemote(baseDir: string, name: string): string {
  return `${baseDir.replace(/\/+$/, '')}/${name}`;
}

async function runRemote(ssh: RemoteShell, command: string): Promise<void> {
  const result = await ssh.execCommand(`${REMOTE_PATH_EXPORT} ${command}`);
  // No exit code means the connection dropped: the outcome is unknown.
  if (result.signal || result.code !== 0) {
    throw new Error(
      (result.stderr || result.stdout || '').trim() ||
        `remote command failed (exit ${result.code ?? 'unknown'})`
    );
  }
}

/**
 * Delete a remote tree. `rm` cannot empty folders without write permission
 * (Go module cache, some Git/Nix trees), so on failure make the real
 * directories writable and try once more. Files are left alone (hard links are
 * shared with other versions) and `find -type d` never follows symlinks.
 */
async function deleteRemoteTree(ssh: RemoteShell, target: string): Promise<void> {
  const word = remotePathShellWord(target);
  await runRemote(
    ssh,
    `rm -rf -- ${word} 2>/dev/null || ` +
      `{ find ${word} -type d ! -perm -700 -exec chmod u+rwx {} \\; 2>/dev/null; rm -rf -- ${word}; }`
  );
}

/** Rename a remote version to a non-version name, then delete it. */
export async function removeRemoteVersionDirs(
  ssh: RemoteShell,
  baseDir: string,
  names: readonly string[],
  onRetired?: VersionRetiredHook
): Promise<VersionRemovalResult> {
  const result: VersionRemovalResult = { removed: [], failures: [] };
  for (const name of names) {
    const full = joinRemote(baseDir, name);
    try {
      const plain = joinRemote(baseDir, `${DELETING_VERSION_PREFIX}${name}`);
      const unique = `${plain}.${randomBytes(4).toString('hex')}`;
      const from = remotePathShellWord(full);
      // `mv` into an existing directory would nest, so pick the free name first.
      const probe = await ssh.execCommand(
        `${REMOTE_PATH_EXPORT} if [ -e ${remotePathShellWord(plain)} ]; then echo taken; fi`
      );
      const retired = (probe.stdout || '').trim() === 'taken' ? unique : plain;
      await runRemote(
        ssh,
        `if [ -e ${from} ] || [ -L ${from} ]; then mv -- ${from} ${remotePathShellWord(retired)}; fi`
      );
      result.removed.push(full);
      await onRetired?.(full);
      await deleteRemoteTree(ssh, retired);
    } catch (error) {
      result.failures.push(`could not delete version ${name}: ${reason(error)}`);
    }
  }
  return result;
}

/** Retry the `.deleting-*` entries found in a remote listing. */
export async function sweepRemoteDeletingVersions(
  ssh: RemoteShell,
  baseDir: string,
  entries: readonly string[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const entry of entries) {
    if (!parseDeletingVersionName(entry)) continue;
    try {
      await deleteRemoteTree(ssh, joinRemote(baseDir, entry));
    } catch (error) {
      failures.push(`could not delete ${entry}: ${reason(error)}`);
    }
  }
  return failures;
}

/**
 * Replace-safe restore of a Git bare mirror archive.
 *
 * The archive is extracted into a hidden temp folder inside the destination
 * (same filesystem), then swapped in by renames only after tar finished and
 * the input pass was complete: any existing `mirror.git` is moved into the
 * temp folder, the new mirror is renamed into place, and the old one is
 * removed with the temp folder. A failure or cancel before the swap leaves the
 * previous mirror untouched; a failed second rename puts the old one back.
 * Only the top-level folder the archive carries (normally `mirror.git`) is
 * replaced; sibling entries in the destination stay intact.
 */
import fs from 'fs/promises';
import path from 'path';
import {
  buildGitRemoteExtractCommand,
  GIT_MIRROR_PREVIOUS_DIR,
  GIT_MIRROR_TEMP_PREFIX,
  type PathRestoreScan,
} from './path-stream-restore';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';

export function gitMirrorRootName(scan: PathRestoreScan): string {
  if (scan.layout.kind !== 'root') {
    throw new Error(
      'Git mirror archive must contain a single top-level mirror directory'
    );
  }
  return scan.layout.rootName;
}

function gitRefusal(mirrorPath: string, detail: string): Error {
  return new Error(`Refusing to restore Git mirror into ${mirrorPath}: ${detail}`);
}

function refusalSymlink(mirrorPath: string): Error {
  return gitRefusal(
    mirrorPath,
    'it is a symbolic link. Remove it or choose another target.'
  );
}

function refusalNotDirectory(mirrorPath: string): Error {
  return gitRefusal(
    mirrorPath,
    'it exists and is not a directory. Remove it or choose another target.'
  );
}

function refusalNotBare(mirrorPath: string): Error {
  return gitRefusal(
    mirrorPath,
    'it does not look like a bare Git repository (missing HEAD, objects/ or refs/). Remove it or choose another target.'
  );
}

/** Map markers printed by the remote prepare script to the same clear errors. */
export function remoteGitMirrorRefusal(stdout: string, mirrorPath: string): Error | null {
  if (stdout.includes('LB_MIRROR_SYMLINK')) return refusalSymlink(mirrorPath);
  if (stdout.includes('LB_MIRROR_NOT_DIR')) return refusalNotDirectory(mirrorPath);
  if (stdout.includes('LB_MIRROR_NOT_BARE')) return refusalNotBare(mirrorPath);
  return null;
}

export type LocalGitMirrorTarget = { mirrorPath: string; exists: boolean };

/**
 * Check an existing destination mirror before anything is written. A missing
 * path or an empty directory is accepted; a symlink, non-directory or
 * non-empty directory without HEAD, objects/ and refs/ is refused.
 */
export async function inspectLocalGitMirrorTarget(
  dest: string,
  mirrorName: string
): Promise<LocalGitMirrorTarget> {
  const mirrorPath = path.join(dest, mirrorName);
  const stat = await fs.lstat(mirrorPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!stat) return { mirrorPath, exists: false };
  if (stat.isSymbolicLink()) throw refusalSymlink(mirrorPath);
  if (!stat.isDirectory()) throw refusalNotDirectory(mirrorPath);
  const entries = await fs.readdir(mirrorPath);
  if (entries.length === 0) return { mirrorPath, exists: true };
  const [head, objects, refs] = await Promise.all([
    fs.lstat(path.join(mirrorPath, 'HEAD')).catch(() => null),
    fs.lstat(path.join(mirrorPath, 'objects')).catch(() => null),
    fs.lstat(path.join(mirrorPath, 'refs')).catch(() => null),
  ]);
  if (!head?.isFile() || !objects?.isDirectory() || !refs?.isDirectory()) {
    throw refusalNotBare(mirrorPath);
  }
  return { mirrorPath, exists: true };
}

export type GitMirrorCommitResult = { replacedExisting: boolean };

type PreserveTempError = Error & { preserveTemp?: boolean };

function withPreserveTemp(error: Error, preserveTemp: boolean): PreserveTempError {
  (error as PreserveTempError).preserveTemp = preserveTemp;
  return error as PreserveTempError;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Message for extraction failures: the previous mirror is untouched. */
export function unchangedGitMirrorError(target: string, error: unknown): Error {
  return new Error(
    `Git mirror restore into ${target} failed; nothing was replaced and the existing mirror (if any) was left unchanged: ${errorMessage(error)}`
  );
}

/**
 * Swap the mirror extracted into `tempDir` into `mirrorPath`. The old mirror
 * is moved into the temp folder first and restored if the second rename
 * fails. On rollback failure the error carries `preserveTemp` so the caller
 * keeps the temp folder (which still holds the previous mirror).
 */
export async function commitLocalGitMirror(options: {
  tempDir: string;
  mirrorPath: string;
  mirrorName: string;
}): Promise<GitMirrorCommitResult> {
  const { tempDir, mirrorPath, mirrorName } = options;
  const newMirror = path.join(tempDir, mirrorName);
  const extracted = await fs.lstat(newMirror).catch(() => null);
  if (!extracted?.isDirectory()) {
    throw new Error(
      `Git mirror restore into ${mirrorPath} failed; nothing was replaced and the existing mirror (if any) was left unchanged: archive did not extract a directory named ${mirrorName}/`
    );
  }
  const existing = await fs.lstat(mirrorPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  // Under its own name, so a cleanup after a crash can put it back.
  const oldBackup = path.join(tempDir, GIT_MIRROR_PREVIOUS_DIR, mirrorName);
  let movedOld = false;
  if (existing) {
    try {
      await fs.mkdir(path.dirname(oldBackup));
      await fs.rename(mirrorPath, oldBackup);
      movedOld = true;
    } catch (error) {
      throw new Error(
        `Failed to replace Git mirror at ${mirrorPath}; the existing mirror was left unchanged: ${errorMessage(error)}`
      );
    }
  }
  try {
    await fs.rename(newMirror, mirrorPath);
  } catch (error) {
    if (movedOld) {
      try {
        await fs.rename(oldBackup, mirrorPath);
      } catch (rollbackError) {
        throw withPreserveTemp(
          new Error(
            `Failed to replace Git mirror at ${mirrorPath} and could not restore the previous mirror; it remains at ${oldBackup}: ${errorMessage(error)} (rollback: ${errorMessage(rollbackError)})`
          ),
          true
        );
      }
    }
    throw new Error(
      `Failed to commit Git mirror restore to ${mirrorPath}; the existing mirror (if any) was left unchanged: ${errorMessage(error)}`
    );
  }
  return { replacedExisting: Boolean(existing) };
}

export type RemoteGitMirrorRestoreCommands = {
  /** Validate the target, create the destination if needed, print `LB_TMP <dir>`. */
  prepare: string;
  /** `tar -xzf -` from stdin into the temp dir (nothing in the target's /tmp). */
  extract: (tempDir: string) => string;
  /** Swap the extracted mirror into place (separate command after the full pass). */
  commit: (tempDir: string) => string;
  /** Remove the temp dir (and old mirror left in it) on failure/cancel. */
  cleanup: (tempDir: string) => string;
};

/** POSIX sh / BusyBox commands for a remote Git mirror restore (exported for tests). */
export function buildRemoteGitMirrorRestoreCommands(
  targetPath: string,
  mirrorName: string
): RemoteGitMirrorRestoreCommands {
  const target = remotePathShellWord(targetPath);
  const root = shellSingleQuote(mirrorName);
  const tempTemplate = `${target}/${shellSingleQuote(`${GIT_MIRROR_TEMP_PREFIX}XXXXXX`)}`;
  const cleanupScript = (dirWord: string) =>
    `chmod -R u+rwX -- ${dirWord} 2>/dev/null; rm -rf -- ${dirWord}`;
  const mirror = `"$t"/${root}`;
  return {
    prepare:
      `${REMOTE_STANDARD_PATH}; t=${target}; m=${mirror}; ` +
      `if [ -L "$m" ]; then echo LB_MIRROR_SYMLINK; exit 0; fi; ` +
      `if [ -e "$m" ]; then ` +
      `if [ ! -d "$m" ]; then echo LB_MIRROR_NOT_DIR; exit 0; fi; ` +
      `if { ! ls -A "$m" >/dev/null 2>&1 || [ -n "$(ls -A "$m")" ]; } && { [ ! -f "$m/HEAD" ] || [ ! -d "$m/objects" ] || [ ! -d "$m/refs" ]; }; then echo LB_MIRROR_NOT_BARE; exit 0; fi; ` +
      `fi; ` +
      `mkdir -p -- "$t" && d=$(mktemp -d ${tempTemplate}) && printf 'LB_TMP %s\\n' "$d"`,
    extract: (tempDir) => buildGitRemoteExtractCommand(tempDir),
    commit: (tempDir) => {
      const d = shellSingleQuote(tempDir);
      const newMirror = `"$d"/${root}`;
      const deleteTemp = `chmod -R u+rwX -- "$d" 2>/dev/null; rm -rf -- "$d"`;
      return (
        `${REMOTE_STANDARD_PATH}; t=${target}; m=${mirror}; d=${d}; ` +
        `if [ -e "$m" ] || [ -L "$m" ]; then ` +
        `if ! mv -- "$m" "$d/previous"; then echo LB_COMMIT_MOVE_OLD_FAILED; ${deleteTemp}; exit 4; fi; ` +
        `if mv -- ${newMirror} "$m"; then echo LB_REPLACED; ${deleteTemp}; exit 0; fi; ` +
        `if mv -- "$d/previous" "$m"; then echo LB_COMMIT_ROLLED_BACK; ${deleteTemp}; exit 5; fi; ` +
        `echo LB_COMMIT_ROLLBACK_FAILED; exit 6; ` +
        `fi; ` +
        `if mv -- ${newMirror} "$m"; then ${deleteTemp}; exit 0; fi; ` +
        `echo LB_COMMIT_FAILED; ${deleteTemp}; exit 7`
      );
    },
    cleanup: (tempDir) => cleanupScript(shellSingleQuote(tempDir)),
  };
}

export { GIT_MIRROR_TEMP_PREFIX };

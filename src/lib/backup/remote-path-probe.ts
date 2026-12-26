import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';

export type RemotePathKind = 'dir' | 'file' | 'missing';

/**
 * Remote shell command that classifies a path without breaking on quotes/spaces.
 * The path is expanded through remotePathShellWord (so `~/…` means $HOME, as it
 * does for rsync/scp) inside a single-quoted script, then the whole script is
 * single-quoted for a POSIX login shell.
 *
 * Must not require bash: minimal targets (Alpine/BusyBox, which is exactly what
 * Docker hosts tend to be) have no bash, and the probe would then report a
 * perfectly good artifact as missing.
 */
export function buildRemotePathKindCommand(remotePath: string): string {
  const script = `p=${remotePathShellWord(remotePath)}; if test -d "$p"; then echo dir; elif test -e "$p"; then echo file; else echo missing; fi`;
  return `sh -lc ${shellSingleQuote(script)}`;
}

export function parseRemotePathKind(stdout: string | null | undefined): RemotePathKind {
  const kind = (stdout || '').trim();
  return kind === 'dir' || kind === 'file' ? kind : 'missing';
}

/** Exit status of {@link buildRemoteSourceReadableCommand} for a missing path. */
export const REMOTE_SOURCE_MISSING_EXIT = 2;
/** Exit status of {@link buildRemoteSourceReadableCommand} for an unreadable path. */
export const REMOTE_SOURCE_UNREADABLE_EXIT = 3;

/**
 * Remote check used by validation for a server path source: the SSH user must
 * be able to read the path, not just see it. A directory has to be enterable
 * and listable (that is what rsync and the SCP fallback's `cd && find` need).
 * Exit 0 = readable, {@link REMOTE_SOURCE_MISSING_EXIT} = missing,
 * {@link REMOTE_SOURCE_UNREADABLE_EXIT} = exists but not readable (the shell's
 * own `cd`/`ls` error is left on stderr).
 */
export function buildRemoteSourceReadableCommand(sourcePath: string): string {
  const script = `p=${remotePathShellWord(sourcePath)}; test -e "$p" || exit ${REMOTE_SOURCE_MISSING_EXIT}; if test -d "$p"; then cd "$p" && ls -A >/dev/null || exit ${REMOTE_SOURCE_UNREADABLE_EXIT}; else test -r "$p" || exit ${REMOTE_SOURCE_UNREADABLE_EXIT}; fi`;
  return `sh -lc ${shellSingleQuote(script)}`;
}

/** Remote check used by validation: path exists, or its parent is writable. */
export function buildRemoteDestWritableCommand(destPath: string): string {
  const script = `p=${remotePathShellWord(destPath)}; d=$(dirname -- "$p"); test -d "$p" || test -w "$d"`;
  return `sh -lc ${shellSingleQuote(script)}`;
}

/** Last non-empty lines of a remote command's output, joined for one log line. */
export function lastRemoteOutputLines(text: string | null | undefined, maxLines = 3): string {
  return (text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-maxLines)
    .join(' | ');
}

/**
 * Files listed by the SCP fallback (`<size> ./<path>` lines). A failed listing
 * (missing path, a `cd`/`find` permission error, …) throws with the remote
 * error instead of passing for an empty folder, and an empty listing says what
 * the fallback cannot copy.
 */
export function parseScpFallbackFileList(
  result: { code: number | null; stdout: string; stderr: string },
  context: { remotePath: string; serverName: string; username: string }
): Array<{ path: string; size: number }> {
  const where = `${context.remotePath} on ${context.serverName} (SSH user ${context.username})`;
  if (result.code !== 0) {
    const detail =
      lastRemoteOutputLines(result.stderr || result.stdout) ||
      `exit ${result.code ?? 'unknown'}`;
    throw new Error(`Cannot list source path ${where}: ${detail}`);
  }
  const files = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+) \.\/(.+)$/.exec(line);
      if (!match) {
        // A newline in a name splits its line; copying part of it would lose data.
        throw new Error(
          `Unexpected line in the file list of ${where}: ${JSON.stringify(line.slice(0, 200))}. Install rsync or tar on the source server.`
        );
      }
      return { path: match[2]!, size: Number(match[1]) };
    });
  if (files.length === 0) {
    throw new Error(
      `No regular files found in ${where}. The source has neither rsync nor tar, and the SCP fallback copies regular files only (no symlinks or empty folders); install rsync on the source server for a full mirror.`
    );
  }
  return files;
}

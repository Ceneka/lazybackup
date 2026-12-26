/**
 * Remote rsync/scp operands (`user@host:path`).
 *
 * The path of a remote operand is not data: it reaches the login shell of the
 * remote host, and *who* quotes it depends on the client:
 *
 * - rsync >= 3.2.4 (and RHEL's patched 3.1.3) backslash-escapes every shell
 *   character itself except the wildcards `* ? [ ]`, which it leaves to the
 *   remote shell: `dir[1]` silently becomes `dir1` when that sibling exists.
 *   A backslash in front of a wildcard is passed through as an escape, any
 *   other backslash is doubled by rsync.
 * - older rsync passes the path as is, so a space splits it and `$(…)` runs.
 *
 * The version number does not tell which one a binary is (distributions
 * backport the change), so {@link detectRsyncArgStyle} asks the binary. Every
 * remote operand must be built here; never interpolate `host:path` by hand.
 */
import { execFile } from 'child_process';
import { assertSafePathString } from '@/lib/backup/local-paths';
import { RSYNC_ARG_ENV, shellSingleQuote, sshUserHost } from './rsync';

/** `escaped`: rsync quotes all but wildcards. `raw`: the remote shell gets the path verbatim. */
export type RsyncArgStyle = 'escaped' | 'raw';

const PROBE_MARKER = 'lb-args:';

/** `rsync -e` command that prints the arguments rsync would send and exits. */
const PROBE_RSH = `sh -c 'echo "${PROBE_MARKER} $*" >&2; exit 9' sh`;

const PROBE_ARGV = ['-n', '-e', PROBE_RSH, 'lbprobe:/lb probe', '/dev/null'];

/** Shell command running the same probe on another host (direct server→server). */
export function buildRsyncArgStyleProbeCommand(rsyncCommand = 'rsync'): string {
  return `${rsyncCommand} ${PROBE_ARGV.map(shellSingleQuote).join(' ')} 2>&1 || true`;
}

/** Shell prefix with {@link RSYNC_ARG_ENV} for an rsync started on another host. */
export const RSYNC_ARG_ENV_SHELL = Object.entries(RSYNC_ARG_ENV)
  .map(([key, value]) => `${key}=${value}`)
  .join(' ');

/** Null when the output is not from the probe (rsync missing or unsupported). */
export function parseRsyncArgStyle(output: string): RsyncArgStyle | null {
  const line = output.split(/\r?\n/).find((entry) => entry.includes(PROBE_MARKER));
  if (!line) return null;
  if (line.includes('/lb\\ probe')) return 'escaped';
  if (line.includes('/lb probe')) return 'raw';
  return null;
}

/** How the rsync on this host passes remote paths. Unknown = the modern style. */
export async function detectRsyncArgStyle(): Promise<RsyncArgStyle> {
  const output = await new Promise<string>((resolve) => {
    execFile(
      'rsync',
      PROBE_ARGV,
      { timeout: 10_000, env: { ...process.env, ...RSYNC_ARG_ENV } },
      (_error, stdout, stderr) => resolve(`${stdout ?? ''}\n${stderr ?? ''}`)
    );
  });
  return parseRsyncArgStyle(output) ?? 'escaped';
}

/** Split a leading `~` or `~user` the remote shell must still expand. */
function splitTilde(path: string): { tilde: string; rest: string } {
  const match = /^~[A-Za-z0-9._-]*(?=\/|$)/.exec(path);
  if (!match) return { tilde: '', rest: path };
  return { tilde: match[0], rest: path.slice(match[0].length) || '/' };
}

function prepareRemotePath(remotePath: string): { tilde: string; rest: string } {
  const safe = assertSafePathString(remotePath, 'Remote path');
  // A relative path starting with `-` would be read as an option there.
  return splitTilde(safe.startsWith('-') ? `./${safe}` : safe);
}

/** `user@host:path` for an rsync client of the given style. */
export function rsyncRemoteOperand(
  target: { username: string; host: string },
  remotePath: string,
  style: RsyncArgStyle
): string {
  const { tilde, rest } = prepareRemotePath(remotePath);
  const quoted =
    style === 'raw'
      ? shellSingleQuote(rest)
      : // Only the wildcards: rsync escapes (and doubles) everything else.
        rest.replace(/[*?[\]]/g, '\\$&');
  return `${sshUserHost(target.username, target.host)}:${tilde}${quoted}`;
}

/**
 * `user@host:path` for a file scp **downloads**. Backslash escapes are read
 * the same way by the legacy protocol (remote shell, plus scp's own check of
 * the returned name) and by the SFTP mode of OpenSSH 9+ (its glob). Uploads
 * have no such common form (SFTP uses the target literally), so files are
 * pushed with `pushFileOverSsh` instead of scp.
 */
export function scpRemoteSource(
  target: { username: string; host: string },
  remotePath: string
): string {
  const { tilde, rest } = prepareRemotePath(remotePath);
  return `${sshUserHost(target.username, target.host)}:${tilde}${rest.replace(/[^A-Za-z0-9_./\u0080-\uffff-]/g, '\\$&')}`;
}

/** {@link rsyncRemoteOperand} for the rsync binary of this host. */
export async function localRsyncOperand(
  target: { username: string; host: string },
  remotePath: string
): Promise<string> {
  return rsyncRemoteOperand(target, remotePath, await detectRsyncArgStyle());
}

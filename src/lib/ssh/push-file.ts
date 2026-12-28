/**
 * Write one local file to an exact remote path without rsync.
 *
 * scp cannot do this for every name: its SFTP mode takes the target literally
 * while the legacy protocol passes it to a shell, and neither tells the other's
 * quoting apart. A stream into `cat` with a quoted path behaves the same on
 * every server.
 */
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import { pipeline, type Readable } from 'stream';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import { createThrottleTransform } from '@/lib/net/throttle';
import { remotePathShellWord } from './rsync';
import { streamFileToRemoteCommand, type SshCommandTarget } from './stream-command';
import { REMOTE_STANDARD_PATH } from './remote-path';

/** First log line of every copy that ran without rsync on the server. */
export const SSH_TRANSFER_LOG_LINE = 'Transfer: SSH stream (no rsync on the server)';

/**
 * The file is written beside the target and renamed after its size matched, so
 * an interrupted copy never replaces a good file with a truncated one.
 */
export async function pushFileOverSsh(options: {
  target: SshCommandTarget;
  localPath: string;
  remotePath: string;
  bandwidthLimitKbps?: number | null;
  /** `remotePath` is itself a temporary name the caller checks, renames and cleans up. */
  toTemporaryName?: boolean;
  /** A file already at the target keeps its mode. */
  keepExistingMode?: boolean;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  options.signal?.throwIfAborted();
  const handle = await fs.open(options.localPath, 'r');
  const stat = await handle.stat();
  let input: Readable = handle.createReadStream();
  if (options.bandwidthLimitKbps != null) {
    const throttle = createThrottleTransform(
      bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
    );
    // Errors reach the consumer through the destroyed transform.
    pipeline(input, throttle, () => {});
    input = throttle;
  }
  const target = remotePathShellWord(options.remotePath);
  const temp = options.toTemporaryName
    ? target
    : remotePathShellWord(`${options.remotePath}.${randomBytes(6).toString('hex')}.partial`);
  const mode = (stat.mode & 0o777).toString(8).padStart(3, '0');
  const result = await streamFileToRemoteCommand({
    username: options.target.username,
    host: options.target.host,
    port: options.target.port,
    identityKeyPath: options.target.identityKeyPath,
    remoteCommand:
      `${REMOTE_STANDARD_PATH}; umask 077; ` +
      `if cat > ${temp} && size=$(wc -c < ${temp}) && { [ "$size" -eq ${stat.size} ] || ` +
      `{ echo "wrote $size of ${stat.size} bytes" >&2; false; }; } && ` +
      `chmod ${options.keepExistingMode ? `"$(stat -c %a ${target} 2>/dev/null || echo ${mode})"` : mode} ${temp}${options.toTemporaryName ? '' : ` && mv -f ${temp} ${target}`}; then exit 0; fi; rm -f ${temp}; exit 1`,
    inputStream: input,
    inputLabel: options.localPath,
    signal: options.signal,
  });
  return {
    stdout: [
      SSH_TRANSFER_LOG_LINE,
      'Number of files: 1 (reg: 1)',
      `Total file size: ${stat.size} bytes`,
      `Total transferred file size: ${stat.size} bytes`,
    ].join('\n'),
    stderr: result.stderr,
  };
}

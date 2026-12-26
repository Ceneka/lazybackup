/**
 * Pull from a server that has neither rsync nor tar: one scp per regular file.
 * scp exits 0 for a file that was cut short at the source, so every file is
 * compared with the size the listing reported.
 */
import fs from 'fs/promises';
import path from 'path';
import { createExcludeMatcher } from '@/lib/backup/exclude-patterns';
import { parseScpFallbackFileList } from '@/lib/backup/remote-path-probe';
import { mapWithConcurrency } from '@/lib/dedup/concurrency';
import { ensureKnownHostsFile } from '@/lib/ssh/known-hosts';
import { scpRemoteSource } from '@/lib/ssh/remote-operand';
import {
  buildFindCommand,
  buildScpArgv,
  remotePathShellWord,
  runScp,
} from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';

/** Concurrent scp processes (one SSH connection each). */
export const SCP_FALLBACK_CONCURRENCY = 4;

export async function pullTreeWithScp(options: {
  ssh: SshSession;
  server: { name?: string | null; username: string; host: string; port: number };
  remotePath: string;
  localDestination: string;
  keyPath: string;
  excludePatterns: string[];
  bandwidthLimitKbps?: number | null;
  signal?: AbortSignal;
  deps?: { runScp: typeof runScp };
}): Promise<{ stdout: string; stderr: string }> {
  const { server, signal } = options;
  const copy = options.deps?.runScp ?? runScp;
  const excluded = createExcludeMatcher(options.excludePatterns);
  const listing = await options.ssh.execCommand(buildFindCommand(options.remotePath), { signal });
  const files = parseScpFallbackFileList(listing, {
    remotePath: options.remotePath,
    serverName: server.name?.trim() || server.host,
    username: server.username,
  }).filter((file) => !excluded(file.path, false));
  const destRoot = path.resolve(options.localDestination);
  const base = options.remotePath.replace(/\/+$/, '');
  const scpBase = buildScpArgv({
    port: server.port,
    keyPath: options.keyPath,
    knownHostsPath: await ensureKnownHostsFile(),
    bandwidthLimitKbps: options.bandwidthLimitKbps,
  });
  const changed: string[] = [];
  let totalSize = 0;
  let failed = false;
  // One scp (= one SSH connection) per file: keep only a few in flight. sshd's
  // default MaxStartups (10:30:100) resets unauthenticated connections beyond
  // 10, and OpenSSH >= 9.8 PerSourcePenalties then blocks this host entirely.
  await mapWithConcurrency(files, SCP_FALLBACK_CONCURRENCY, async (file) => {
    if (failed) return;
    signal?.throwIfAborted();
    try {
      if (file.path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new Error(`Unsafe path in the source listing: ${file.path}`);
      }
      const local = path.join(destRoot, file.path);
      const existing = await fs.lstat(local).catch(() => null);
      if (existing?.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink: ${file.path}`);
      }
      await fs.mkdir(path.dirname(local), { recursive: true });
      const remote = `${base}/${file.path}`;
      await copy([...scpBase, scpRemoteSource(server, remote), local], { signal });
      const written = await fs.lstat(local);
      if (written.isSymbolicLink()) {
        throw new Error(`Refusing symlink created at destination: ${file.path}`);
      }
      if (written.size !== file.size) {
        // A file that grew since the listing is normal; a short copy is not.
        const now = await options.ssh.execCommand(
          `stat -c %s -- ${remotePathShellWord(remote)}`,
          { signal }
        );
        const current = Number(now.stdout.trim());
        if (now.code !== 0 || current === file.size) {
          throw new Error(
            `Incomplete copy of ${file.path}: ${written.size} of ${file.size} bytes arrived`
          );
        }
        changed.push(file.path);
      }
      totalSize += written.size;
    } catch (error) {
      failed = true;
      throw error;
    }
  });
  return {
    stdout: [
      'SCP Backup Summary:',
      `Number of files: ${files.length}`,
      `Total file size: ${totalSize}`,
      `Total transferred file size: ${totalSize}`,
      ...(changed.length > 0
        ? [
            `WARNING: ${changed.length} file(s) changed while the backup was reading them:`,
            ...changed.slice(0, 20).map((name) => `- ${name}`),
          ]
        : []),
    ].join('\n'),
    stderr: '',
  };
}

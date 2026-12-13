/**
 * Utility functions for building rsync/scp argv (never interpolate into a shell).
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { assertSafePathString } from '@/lib/backup/local-paths';
import { assertBandwidthLimitKbps } from '@/lib/backup/bandwidth';
import { ensureKnownHostsFile, sshStrictHostKeyCliOptions } from './known-hosts';

const execFileAsync = promisify(execFile);

/** Safe single-quoted string for use inside `sh -c` / remote SSH commands */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function assertSafeCliToken(value: string, label: string): string {
  return assertSafePathString(value, label);
}

/**
 * Positional path/token that a CLI (rsync, scp, ssh) must not mistake for an
 * option. Leading `-` is an option injection: e.g. a "path" of
 * `--rsync-path=<cmd>` makes rsync run `<cmd>` on the remote host.
 */
export function assertSafePositionalPath(value: string, label: string): string {
  const safe = assertSafePathString(value, label);
  if (safe.startsWith('-')) {
    throw new Error(`${label} must not start with "-"`);
  }
  return safe;
}

export function assertSshPort(port: number): number {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('Invalid SSH port');
  }
  return n;
}

export function sshUserHost(username: string, host: string): string {
  assertSafePositionalPath(username, 'SSH username');
  assertSafeCliToken(host, 'SSH host');
  if (username.includes('@') || /[\s:]/.test(username) || /[\s]/.test(host)) {
    throw new Error('Invalid SSH username or host');
  }
  return `${username}@${host}`;
}

/**
 * Keepalive/connect limits for transfer SSH clients (rsync `-e ssh`, scp and
 * streamed ssh commands). A blackholed peer otherwise keeps a run "running"
 * for hours; with these it fails after ~3 minutes of silence. The multiplexed
 * control session in session.ts arms its own options.
 */
const TRANSFER_SSH_KEEPALIVE_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['ConnectTimeout', '20'],
  ['ServerAliveInterval', '30'],
  ['ServerAliveCountMax', '6'],
];

function hasSshOption(argv: readonly string[], key: string): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-o' && argv[i + 1]?.startsWith(`${key}=`)) return true;
    if (arg?.startsWith(`${key}=`)) return true;
  }
  return false;
}

/** Append the transfer keepalive options unless the argv already sets them. */
export function withTransferSshKeepalive(argv: readonly string[]): string[] {
  const result = [...argv];
  for (const [key, value] of TRANSFER_SSH_KEEPALIVE_OPTIONS) {
    if (!hasSshOption(result, key)) {
      result.push('-o', `${key}=${value}`);
    }
  }
  return result;
}

export async function sshCliArgv(options: {
  port: number;
  keyPath: string;
}): Promise<string[]> {
  const port = assertSshPort(options.port);
  assertSafeCliToken(options.keyPath, 'SSH identity path');
  const knownHostsPath = await ensureKnownHostsFile();
  return withTransferSshKeepalive([
    'ssh',
    '-p',
    String(port),
    '-i',
    options.keyPath,
    '-F',
    '/dev/null',
    ...sshStrictHostKeyCliOptions(knownHostsPath),
  ]);
}

/**
 * A shell word for a remote path that expands a leading `~` on the remote
 * host, matching rsync/scp (`host:~/dir` expands `~`) instead of creating a
 * literal `~` directory with quoted mkdir/ls/rm. The path is otherwise
 * single-quoted, so no shell metacharacters are interpreted.
 */
export function remotePathShellWord(remotePath: string): string {
  if (!remotePath) {
    throw new Error('Remote path is required');
  }
  if (remotePath === '~') {
    return '"$HOME"';
  }
  if (remotePath.startsWith('~/')) {
    return `"$HOME"/${shellSingleQuote(remotePath.slice(2))}`;
  }
  return shellSingleQuote(remotePath);
}

/** rsync `-e` takes a single command string; quote args that need it. */
export function formatRshArgument(sshArgv: string[]): string {
  return sshArgv
    .map((a) => (/[\s"']/.test(a) ? shellSingleQuote(a) : a))
    .join(' ');
}

/**
 * `--link-dest` is only ever a sibling version folder (`../YYYY-MM-DD_HH-mm-ss`).
 * Anything else is refused so the option cannot point rsync somewhere else.
 */
export function assertLinkDest(value: string): string {
  if (!/^\.\.\/\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/.test(value)) {
    throw new Error('Invalid rsync link-dest');
  }
  return value;
}

export function buildRsyncArgv(options: {
  sourcePath: string;
  destinationPath: string;
  excludePatterns?: string[];
  additionalOptions?: string[];
  rsh?: string;
  /** Remove dest files that no longer exist at source (rsync --delete, not --delete-excluded) */
  deleteExtraneous?: boolean;
  /**
   * Previous version folder, relative to the destination (`../<version>`):
   * unchanged files are hard-linked from it instead of copied again.
   */
  linkDest?: string | null;
  /** Cap the transfer in KiB/s (rsync --bwlimit). Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
}): string[] {
  const sourcePath = assertSafePositionalPath(options.sourcePath, 'Source path');
  const destinationPath = assertSafePositionalPath(options.destinationPath, 'Destination path');
  const args = ['-avz', '--stats', '--safe-links'];
  if (options.bandwidthLimitKbps != null) {
    args.push(`--bwlimit=${assertBandwidthLimitKbps(options.bandwidthLimitKbps)}`);
  }
  if (options.deleteExtraneous) {
    args.push('--delete');
  }
  if (options.linkDest) {
    args.push(`--link-dest=${assertLinkDest(options.linkDest)}`);
  }
  if (options.rsh) {
    args.push('-e', options.rsh);
  }
  if (options.additionalOptions?.length) {
    for (const opt of options.additionalOptions) {
      assertSafeCliToken(opt, 'rsync option');
      args.push(opt);
    }
  }
  for (const pattern of options.excludePatterns || []) {
    assertSafeCliToken(pattern, 'Exclude pattern');
    args.push(`--exclude=${pattern}`);
  }
  args.push(sourcePath, destinationPath);
  return args;
}

/**
 * Remote-shell rsync command: every interpolated value is single-quoted.
 * Prefer {@link runRsync} / {@link buildRsyncArgv} on the LazyBackup host.
 */
export function buildRsyncCommand(
  sourcePath: string,
  destinationPath: string,
  excludePatterns: string[] = [],
  additionalOptions: string[] = [],
  rshShell?: string,
  bandwidthLimitKbps?: number | null
): string {
  const argv = buildRsyncArgv({
    sourcePath,
    destinationPath,
    excludePatterns,
    additionalOptions,
    rsh: rshShell,
    bandwidthLimitKbps,
  });
  return ['rsync', ...argv.map(shellSingleQuote)].join(' ');
}

export async function runRsync(
  argv: string[],
  options?: { maxBuffer?: number; signal?: AbortSignal }
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('rsync', argv, {
    maxBuffer: options?.maxBuffer ?? 32 * 1024 * 1024,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  return { stdout: stdout || '', stderr: stderr || '' };
}

export function buildScpArgv(options: {
  port: number;
  keyPath: string;
  knownHostsPath: string;
  recursive?: boolean;
  /** Cap the transfer in KiB/s (converted to scp's Kbit/s). Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
}): string[] {
  const port = assertSshPort(options.port);
  assertSafeCliToken(options.keyPath, 'SSH identity path');
  const args = withTransferSshKeepalive([
    '-P',
    String(port),
    '-F',
    '/dev/null',
    '-i',
    options.keyPath,
    ...sshStrictHostKeyCliOptions(options.knownHostsPath),
  ]);
  if (options.bandwidthLimitKbps != null) {
    // scp -l is Kbit/s; the limit is stored in KiB/s.
    args.push('-l', String(assertBandwidthLimitKbps(options.bandwidthLimitKbps) * 8));
  }
  if (options.recursive) {
    args.push('-r');
  }
  return args;
}

export async function runScp(
  argv: string[],
  options?: { maxBuffer?: number; signal?: AbortSignal }
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('scp', argv, {
    maxBuffer: options?.maxBuffer ?? 32 * 1024 * 1024,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  return { stdout: stdout || '', stderr: stderr || '' };
}

/**
 * Remote `find` listing relative paths under remotePath (no shell interpolation).
 * Uses `cd` + `find .` so results are relative (not absolute) and excludes are quoted.
 */
export function buildFindCommand(remotePath: string, excludePatterns: string[] = []): string {
  assertSafeCliToken(remotePath, 'Remote path');
  const quoted = remotePathShellWord(remotePath);
  const pruneParts: string[] = [];
  for (const pattern of excludePatterns) {
    assertSafeCliToken(pattern, 'Exclude pattern');
    const rel = pattern.replace(/^\.\//, '');
    pruneParts.push(`-path ${shellSingleQuote(`./${rel}`)} -prune -o`);
  }
  const prune = pruneParts.length ? `${pruneParts.join(' ')} ` : '';
  return `cd ${quoted} && find . ${prune}-type f -print`;
}

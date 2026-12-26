/**
 * Utility functions for building rsync/scp argv (never interpolate into a shell).
 */
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { assertSafePathString } from '@/lib/backup/local-paths';
import { assertBandwidthLimitKbps } from '@/lib/backup/bandwidth';
import { PRESERVE_METADATA_RSYNC_FLAGS } from '@/lib/backup/preserve-metadata';
import { ensureKnownHostsFile, sshStrictHostKeyCliOptions } from './known-hosts';
import { RsyncOutputCollector, resolveRsyncExit } from './rsync-output';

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

/** `--filter=P …` args: destination entries that `--delete` must not remove. */
export function protectFilterArgs(rules: readonly string[] | undefined): string[] {
  return (rules ?? []).map((rule) => {
    if (!rule.startsWith('P /')) throw new Error('Invalid rsync protect rule');
    return assertSafeCliToken(`--filter=${rule}`, 'rsync filter');
  });
}

export function buildRsyncArgv(options: {
  sourcePath: string;
  destinationPath: string;
  excludePatterns?: string[];
  additionalOptions?: string[];
  rsh?: string;
  /** Remove dest files that no longer exist at source (rsync --delete, not --delete-excluded) */
  deleteExtraneous?: boolean;
  /** Filter rules (`P /name`) for destination entries `--delete` must keep. */
  protectFilters?: string[];
  /** Add -H -A -X -S --numeric-ids (hard links, ACLs, xattrs, sparse files, numeric ids). */
  preserveMetadata?: boolean;
  /**
   * Previous version folder, relative to the destination (`../<version>`):
   * unchanged files are hard-linked from it instead of copied again.
   */
  linkDest?: string | null;
  /** Cap the transfer in KiB/s (rsync --bwlimit). Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /**
   * Restores: compare file contents (`--checksum`). The default size+mtime
   * check would leave a damaged file with an unchanged size and date alone.
   */
  checksum?: boolean;
}): string[] {
  const sourcePath = assertSafePositionalPath(options.sourcePath, 'Source path');
  const destinationPath = assertSafePositionalPath(options.destinationPath, 'Destination path');
  const args = ['-avz', '--stats', '--safe-links'];
  if (options.preserveMetadata) {
    args.push(...PRESERVE_METADATA_RSYNC_FLAGS);
  }
  if (options.checksum) {
    args.push('--checksum');
  }
  if (options.bandwidthLimitKbps != null) {
    args.push(`--bwlimit=${assertBandwidthLimitKbps(options.bandwidthLimitKbps)}`);
  }
  if (options.deleteExtraneous) {
    args.push('--delete', ...protectFilterArgs(options.protectFilters));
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

export type RsyncMetadataCapabilities = {
  available: boolean;
  acls: boolean;
  xattrs: boolean;
  /** First line of `rsync --version` or the probe error, for error messages. */
  detail: string;
};

/**
 * Parse `rsync --version` capability flags. Output lists `ACLs` / `xattrs`
 * when compiled with support and `no ACLs` / `no xattrs` when not.
 */
export function parseRsyncVersionCapabilities(output: string): {
  acls: boolean;
  xattrs: boolean;
} {
  const text = output || '';
  const lower = text.toLowerCase();
  const has = (name: string): boolean => {
    if (new RegExp(`\\bno\\s+${name}\\b`).test(lower)) return false;
    return new RegExp(`\\b${name}\\b`).test(lower);
  };
  return { acls: has('acls'), xattrs: has('xattrs') };
}

function firstVersionLine(output: string): string {
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function probeErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const line = error.message.split(/\r?\n/, 1)[0]?.trim();
    return line || error.name || 'probe failed';
  }
  return String(error || 'probe failed');
}

/** Probe the local rsync binary's ACL/xattr support. Never throws. */
export async function probeLocalRsyncCapabilities(): Promise<RsyncMetadataCapabilities> {
  try {
    const { stdout, stderr } = await execFileAsync('rsync', ['--version'], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${stdout || ''}${stderr ? `\n${stderr}` : ''}`;
    const parsed = parseRsyncVersionCapabilities(output);
    return {
      available: true,
      ...parsed,
      detail: firstVersionLine(output),
    };
  } catch (error) {
    return {
      available: false,
      acls: false,
      xattrs: false,
      detail: probeErrorDetail(error),
    };
  }
}

/** Human explanation of missing metadata support, or null when supported. */
export function rsyncMetadataCapabilityProblem(
  caps: RsyncMetadataCapabilities,
  label: string
): string | null {
  if (!caps.available) {
    return `rsync is not available on ${label}${caps.detail ? ` (${caps.detail})` : ''}`;
  }
  const missing: string[] = [];
  if (!caps.acls) missing.push('ACLs');
  if (!caps.xattrs) missing.push('xattrs');
  if (missing.length === 0) return null;
  return `rsync on ${label} does not support ${missing.join(' and ')}${
    caps.detail ? ` (${caps.detail})` : ''
  }`;
}

/** Throw an actionable error unless rsync on the endpoint supports ACLs and xattrs. */
export function assertRsyncMetadataCapabilities(
  caps: RsyncMetadataCapabilities,
  label: string
): void {
  const problem = rsyncMetadataCapabilityProblem(caps, label);
  if (!problem) return;
  const hint = caps.available
    ? 'Install or upgrade rsync built with ACL and xattr support, or disable preserveMetadata.'
    : 'Install rsync (with ACL and xattr support) or disable preserveMetadata.';
  throw new Error(
    `preserveMetadata requires rsync with ACLs and xattrs support on both ends, but ${problem}. ${hint}`
  );
}

export type RsyncExecTarget = {
  execCommand(command: string): Promise<{
    code?: number | null;
    stdout?: string;
    stderr?: string;
  }>;
};

const REMOTE_RSYNC_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"';

/**
 * Probe the remote rsync binary's ACL/xattr support (`rsync --version`).
 * Never throws; returns `available:false` with detail when rsync is absent.
 */
export async function probeRemoteRsyncCapabilities(
  ssh: RsyncExecTarget
): Promise<RsyncMetadataCapabilities> {
  try {
    const result = await ssh.execCommand(`${REMOTE_RSYNC_PATH} rsync --version`);
    const output = `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`;
    if (result.code !== 0 && result.code !== null && result.code !== undefined) {
      const line = (result.stderr || result.stdout || '')
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find(Boolean);
      return {
        available: false,
        acls: false,
        xattrs: false,
        detail: line ? line.slice(0, 120) : `exit ${result.code}`,
      };
    }
    const parsed = parseRsyncVersionCapabilities(output);
    const line = output
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find(Boolean);
    return {
      available: true,
      ...parsed,
      detail: line ? line.slice(0, 120) : '',
    };
  } catch (error) {
    const detail =
      error instanceof Error
        ? error.message.split(/\r?\n/, 1)[0]?.trim() || error.name
        : String(error);
    return { available: false, acls: false, xattrs: false, detail: detail.slice(0, 120) };
  }
}

/** Assert the remote rsync on `label` supports ACLs and xattrs (actionable error). */
export async function assertRemoteRsyncMetadataSupport(
  ssh: RsyncExecTarget,
  label: string
): Promise<void> {
  assertRsyncMetadataCapabilities(await probeRemoteRsyncCapabilities(ssh), label);
}

/** Actionable error when an endpoint has no rsync (SCP fallback cannot keep metadata). */
export function rsyncMetadataMissingRsyncError(label: string): Error {
  return new Error(
    `preserveMetadata requires rsync on ${label}, but rsync was not found (the SCP fallback cannot preserve ACLs, xattrs, hard links or sparse files). Install rsync on ${label} or disable preserveMetadata.`
  );
}

/** Assert the LazyBackup host's rsync supports ACLs and xattrs. */
export async function assertLocalRsyncMetadataSupport(): Promise<void> {
  assertRsyncMetadataCapabilities(await probeLocalRsyncCapabilities(), 'the LazyBackup host');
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

/**
 * Environment for every rsync client: a user's `RSYNC_OLD_ARGS` or
 * `RSYNC_PROTECT_ARGS` would change who quotes remote paths (see
 * remote-operand.ts). Harmless on versions that do not know them.
 */
export const RSYNC_ARG_ENV = { RSYNC_OLD_ARGS: '0', RSYNC_PROTECT_ARGS: '0' } as const;

/** How long an aborted rsync may take to exit before it is killed hard. */
const RSYNC_ABORT_GRACE_MS = 5_000;

/**
 * Run rsync with bounded memory whatever it prints (see rsync-output.ts).
 * `allowVanished` accepts exit 24 with a warning; only backups may set it, a
 * restore that cannot read part of the backup must fail.
 */
export async function runRsync(
  argv: string[],
  options?: { signal?: AbortSignal; allowVanished?: boolean }
): Promise<{ stdout: string; stderr: string }> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const collector = new RsyncOutputCollector();
  const child = spawn('rsync', argv, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...RSYNC_ARG_ENV },
  });
  child.stdout.on('data', collector.onStdout);
  child.stderr.on('data', collector.onStderr);
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    child.kill('SIGTERM');
    hardKill = setTimeout(() => {
      child.kill('SIGKILL');
      // A surviving ssh child may hold the pipes: do not wait for their EOF.
      child.stdout.destroy();
      child.stderr.destroy();
    }, RSYNC_ABORT_GRACE_MS);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }));
      }
    );
    signal?.throwIfAborted();
    return resolveRsyncExit({
      ...exit,
      output: collector.finish(),
      allowVanished: options?.allowVanished === true,
      failure: 'rsync failed',
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(hardKill);
  }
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
 * Remote listing of regular files under remotePath as `<size> ./<path>` lines
 * (no shell interpolation). Exclude patterns are applied by the caller with
 * the rsync-compatible matcher: `find -path` globs cross `/` and would drop
 * files rsync keeps.
 */
export function buildFindCommand(remotePath: string): string {
  assertSafeCliToken(remotePath, 'Remote path');
  return `cd ${remotePathShellWord(remotePath)} && find . -type f -exec stat -c '%s %n' {} +`;
}

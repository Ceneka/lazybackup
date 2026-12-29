import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { SshSession } from './session';
import {
  isBackupArtifactFileName,
  planFileRetentionWithSource,
  type FileCandidate,
  type FileCleanupResult,
  type SourceNamesLister,
} from '@/lib/backup/file-retention';
import { assertSafePathString } from '@/lib/backup/local-paths';
import { assertBandwidthLimitKbps } from '@/lib/backup/bandwidth';
import { PRESERVE_METADATA_RSYNC_FLAGS } from '@/lib/backup/preserve-metadata';
import { ensureKnownHostsFile, sshStrictHostKeyPinnedCliOptions } from './known-hosts';
import {
  assertLinkDest,
  protectFilterArgs,
  shellSingleQuote,
  sshUserHost,
  assertSshPort,
  assertSafeCliToken,
  assertSafePositionalPath,
  remotePathShellWord,
  withTransferSshKeepalive,
} from './rsync';
import {
  RSYNC_ARG_ENV_SHELL,
  buildRsyncArgStyleProbeCommand,
  parseRsyncArgStyle,
  rsyncRemoteOperand,
} from './remote-operand';
import { RsyncOutputCollector, resolveRsyncExit } from './rsync-output';
import { ensureSshTempDir } from './temp-dir';
import { REMOTE_STANDARD_PATH } from './remote-path';

const execFileAsync = promisify(execFile);

/** Marker prefix embedded in authorized_keys comments for reliable cleanup. */
export const EPHEMERAL_KEY_MARKER_PREFIX = 'lazybackup-ephemeral:';

export function buildEphemeralKeyMarker(id?: string): string {
  return `${EPHEMERAL_KEY_MARKER_PREFIX}${id || randomBytes(8).toString('hex')}`;
}

/** Pure helper: build the authorized_keys line we install on the destination. */
export function buildAuthorizedKeysEntry(marker: string, publicKey: string): string {
  const pub = publicKey.trim().replace(/\s+/g, ' ');
  return `${pub} ${marker}`;
}

/**
 * Pure helper: remove lines containing the marker from authorized_keys text.
 * Used by unit tests and as the conceptual model for the remote sed command.
 */
export function stripAuthorizedKeysMarker(authorizedKeysContent: string, marker: string): string {
  const lines = authorizedKeysContent.split(/\r?\n/);
  const kept = lines.filter((line) => !line.includes(marker));
  return kept.join('\n').replace(/\n+$/, '') + (kept.length ? '\n' : '');
}

/** Remote shell snippet that deletes marked lines from ~/.ssh/authorized_keys. */
export function buildRemoveAuthorizedKeysCommand(marker: string): string {
  const escaped = marker.replace(/[\\/&]/g, '\\$&');
  return `${REMOTE_STANDARD_PATH} mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys && sed -i '/${escaped}/d' ~/.ssh/authorized_keys`;
}

export async function generateEphemeralEd25519KeyPair(): Promise<{
  marker: string;
  privateKeyPath: string;
  publicKey: string;
  cleanup: () => Promise<void>;
}> {
  const marker = buildEphemeralKeyMarker();
  const dir = await ensureSshTempDir();
  const id = randomBytes(8).toString('hex');
  const privateKeyPath = path.join(dir, `eph-${id}`);
  const publicKeyPath = `${privateKeyPath}.pub`;

  await execFileAsync('ssh-keygen', [
    '-t',
    'ed25519',
    '-f',
    privateKeyPath,
    '-N',
    '',
    '-C',
    marker,
    '-q',
  ]);
  await fs.chmod(privateKeyPath, 0o600);

  const publicKey = (await fs.readFile(publicKeyPath, 'utf8')).trim();

  return {
    marker,
    privateKeyPath,
    publicKey,
    cleanup: async () => {
      await fs.unlink(privateKeyPath).catch(() => {});
      await fs.unlink(publicKeyPath).catch(() => {});
    },
  };
}

export async function installEphemeralAuthorizedKey(
  destSsh: SshSession,
  marker: string,
  publicKey: string
): Promise<void> {
  const entry = buildAuthorizedKeysEntry(marker, publicKey);
  const quoted = shellSingleQuote(entry);
  const result = await destSsh.execCommand(
    `${REMOTE_STANDARD_PATH} mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo ${quoted} >> ~/.ssh/authorized_keys`
  );
  if (result.code !== 0 && result.code !== null && result.code !== undefined) {
    throw new Error(`Failed to install ephemeral SSH key on destination: ${result.stderr || result.stdout}`);
  }
}

export async function removeEphemeralAuthorizedKey(destSsh: SshSession, marker: string): Promise<void> {
  const result = await destSsh.execCommand(buildRemoveAuthorizedKeysCommand(marker));
  if (result.code !== 0 && result.code !== null && result.code !== undefined) {
    console.warn(`Failed to remove ephemeral SSH key from destination: ${result.stderr || result.stdout}`);
  }
}

/**
 * Remote shell snippet that probes a TCP connection to destHost:destPort.
 * Exported for tests: `PATH=… ( … )` is invalid shell syntax, and the
 * /dev/tcp fallback must pass the host as an argv value (never interpolated).
 */
export function buildReachabilityProbeCommand(
  destHost: string,
  destPort: number,
  timeoutSeconds = 5
): string {
  const port = assertSshPort(destPort);
  assertSafeCliToken(destHost, 'SSH host');
  const hostQ = shellSingleQuote(destHost);
  return [
    `export ${REMOTE_STANDARD_PATH};`,
    `(command -v nc >/dev/null 2>&1 && nc -z -w ${timeoutSeconds} ${hostQ} ${port})`,
    '||',
    `(command -v timeout >/dev/null 2>&1 && command -v bash >/dev/null 2>&1 && timeout ${timeoutSeconds} bash -c 'exec 3<>/dev/tcp/"$1"/"$2"' _ ${hostQ} ${port})`,
    '|| false',
  ].join(' ');
}

export type ReachabilityProbeResult = {
  ok: boolean;
  /** Human-readable outcome (`reachable`, exit status, or captured stderr). */
  detail: string;
};

/**
 * Probe whether the source host can open a TCP connection to dest host:port.
 *
 * Only exit code 0 means reachable. `code === null` is what a control channel
 * reports when it closed without an exit status (e.g. timeout); treating it
 * as success produced false positives and sent every run into a direct attempt
 * that then failed and relayed anyway.
 */
export async function probeSourceCanReachDest(
  sourceSsh: SshSession,
  destHost: string,
  destPort: number,
  timeoutSeconds = 5
): Promise<ReachabilityProbeResult> {
  const cmd = buildReachabilityProbeCommand(destHost, destPort, timeoutSeconds);
  const result = await sourceSsh.execCommand(cmd);
  if (result.code === 0) {
    return { ok: true, detail: 'reachable' };
  }
  const captured = (result.stderr || result.stdout || '').trim();
  const detail = captured || `probe failed (exit ${result.code ?? 'unknown'})`;
  return { ok: false, detail };
}

/**
 * OpenSSH CLI options for the direct source→dest leg: the ephemeral key and the
 * pinned known_hosts file copied to the source. Shared by the handshake probe
 * and the direct rsync so both trust exactly the same destination key.
 */
export function buildEphemeralSshCliOptions(options: {
  destPort: number;
  keyPath: string;
  knownHostsPath: string;
}): string[] {
  return withTransferSshKeepalive([
    '-p',
    String(assertSshPort(options.destPort)),
    '-i',
    options.keyPath,
    '-F',
    '/dev/null',
    ...sshStrictHostKeyPinnedCliOptions(options.knownHostsPath),
  ]);
}

/**
 * Quote ssh option parts for a remote shell command string. Flags stay bare;
 * values (`-p 22`, `-i /tmp/...`, `-o BatchMode=yes`) are single-quoted.
 */
export function quoteEphemeralSshCliOptions(parts: string[]): string {
  return parts
    .map((part) => (part.startsWith('-') && !part.includes('=') ? part : shellSingleQuote(part)))
    .join(' ');
}

export type EphemeralRemoteCredentials = {
  keyPath: string;
  knownHostsPath: string;
};

/**
 * Copy the ephemeral private key and the pinned known_hosts file to the source.
 * The caller cleans them up with {@link cleanupEphemeralCredentials}.
 */
export async function uploadEphemeralCredentials(
  sourceSsh: SshSession,
  ephemeralPrivateKeyPath: string
): Promise<EphemeralRemoteCredentials> {
  const keyPath = `/tmp/lazybackup-eph-${randomBytes(8).toString('hex')}`;
  const knownHostsPath = `/tmp/lazybackup-known-hosts-${randomBytes(8).toString('hex')}`;
  const localKnownHosts = await ensureKnownHostsFile();

  await sourceSsh.putFile(ephemeralPrivateKeyPath, keyPath);
  await sourceSsh.execCommand(`chmod 600 ${shellSingleQuote(keyPath)}`);
  await sourceSsh.putFile(localKnownHosts, knownHostsPath);
  await sourceSsh.execCommand(`chmod 600 ${shellSingleQuote(knownHostsPath)}`);

  return { keyPath, knownHostsPath };
}

/** Remove the copied key/known_hosts from the source (best effort). */
export async function cleanupEphemeralCredentials(
  sourceSsh: SshSession,
  credentials: EphemeralRemoteCredentials
): Promise<void> {
  await sourceSsh
    .execCommand(
      `rm -f ${shellSingleQuote(credentials.keyPath)} ${shellSingleQuote(credentials.knownHostsPath)}`
    )
    .catch(() => {});
}

/**
 * One-line real SSH handshake from the source to the destination using the
 * ephemeral key before the big rsync:
 *
 * - destination rejected the key (authorized_keys not effective)
 * - host key mismatch (pinned known_hosts)
 * - rsync missing on the destination
 *
 * Running `command -v rsync` proves all three plus reachability at once.
 */
export async function handshakeEphemeralDestination(options: {
  sourceSsh: SshSession;
  destUsername: string;
  destHost: string;
  destPort: number;
  credentials: EphemeralRemoteCredentials;
}): Promise<ReachabilityProbeResult> {
  const destUserHost = sshUserHost(options.destUsername, options.destHost);
  const sshOptions = quoteEphemeralSshCliOptions(
    buildEphemeralSshCliOptions({
      destPort: options.destPort,
      keyPath: options.credentials.keyPath,
      knownHostsPath: options.credentials.knownHostsPath,
    })
  );
  const command = `${REMOTE_STANDARD_PATH} ssh ${sshOptions} ${shellSingleQuote(destUserHost)} ${shellSingleQuote('command -v rsync')}`;
  const result = await options.sourceSsh.execCommand(command);
  if (result.code === 0) {
    return { ok: true, detail: (result.stdout || '').trim() || 'ok' };
  }
  const captured = (result.stderr || result.stdout || '').trim();
  return {
    ok: false,
    detail: captured || `handshake failed (exit ${result.code ?? 'unknown'})`,
  };
}

/**
 * Copy ephemeral private key to source, run rsync from source → dest, then remove key from source.
 */
export async function runEphemeralDirectRsync(options: {
  sourceSsh: SshSession;
  sourcePath: string;
  destUsername: string;
  destHost: string;
  destPort: number;
  destPath: string;
  ephemeralPrivateKeyPath: string;
  excludePatterns?: string[];
  deleteExtraneous?: boolean;
  /** rsync filter rules (`P /name`) for destination entries `--delete` must keep. */
  protectFilters?: string[];
  /** Add -H -A -X -S --numeric-ids (hard links, ACLs, xattrs, sparse, numeric ids). */
  preserveMetadata?: boolean;
  /** Previous version (`../<version>`) on the destination to hard-link from. */
  linkDest?: string | null;
  /** Cap the transfer in KiB/s (rsync --bwlimit). Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /**
   * Key/known_hosts already copied to the source by the caller (handshake
   * step). When set, this function neither uploads nor removes them.
   */
  remoteCredentials?: EphemeralRemoteCredentials;
  /** The source is one file: copy it into `destPath` (no excludes, no delete). */
  sourceIsFile?: boolean;
  /** Accept a few files that vanished while reading (rsync exit 24). Backups only. */
  allowVanished?: boolean;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  const destPort = assertSshPort(options.destPort);
  assertSafePositionalPath(options.sourcePath, 'Source path');
  assertSafePositionalPath(options.destPath, 'Destination path');
  const ownsCredentials = !options.remoteCredentials;
  let credentials: EphemeralRemoteCredentials | null = null;

  try {
    credentials =
      options.remoteCredentials ??
      (await uploadEphemeralCredentials(options.sourceSsh, options.ephemeralPrivateKeyPath));

    const excludeArgs = (options.sourceIsFile ? [] : options.excludePatterns || [])
      .map((pattern) => {
        assertSafePathString(pattern, 'Exclude pattern');
        return `--exclude=${shellSingleQuote(pattern)}`;
      })
      .join(' ');

    const sourceArg =
      options.sourceIsFile || options.sourcePath.endsWith('/')
        ? options.sourcePath
        : `${options.sourcePath}/`;
    // The rsync of the *source* server builds the remote path: ask that one.
    const style = await options.sourceSsh.execCommand(
      `${REMOTE_STANDARD_PATH} ${RSYNC_ARG_ENV_SHELL} ${buildRsyncArgStyleProbeCommand()}`,
      { signal: options.signal }
    );
    const destArg = rsyncRemoteOperand(
      { username: options.destUsername, host: options.destHost },
      options.sourceIsFile ? `${options.destPath.replace(/\/+$/, '')}/` : options.destPath,
      parseRsyncArgStyle(`${style.stdout || ''}\n${style.stderr || ''}`) ?? 'escaped'
    );

    const sshOptsQuoted = quoteEphemeralSshCliOptions(
      buildEphemeralSshCliOptions({
        destPort,
        keyPath: credentials.keyPath,
        knownHostsPath: credentials.knownHostsPath,
      })
    );
    const deleteArg = options.deleteExtraneous && !options.sourceIsFile
      ? `--delete ${protectFilterArgs(options.protectFilters)
          .map((arg) => `${shellSingleQuote(arg)} `)
          .join('')}`
      : '';
    const fileArg = options.sourceIsFile ? '--copy-links ' : '';
    const metadataArg = options.preserveMetadata
      ? `${PRESERVE_METADATA_RSYNC_FLAGS.join(' ')} `
      : '';
    const linkDestArg = options.linkDest
      ? `${shellSingleQuote(`--link-dest=${assertLinkDest(options.linkDest)}`)} `
      : '';
    const bandwidthArg =
      options.bandwidthLimitKbps != null
        ? `--bwlimit=${assertBandwidthLimitKbps(options.bandwidthLimitKbps)} `
        : '';
    const rsyncCmd = `${REMOTE_STANDARD_PATH} ${RSYNC_ARG_ENV_SHELL} rsync -avz --stats --safe-links ${fileArg}${metadataArg}${bandwidthArg}${deleteArg}${linkDestArg}${excludeArgs} -e ${shellSingleQuote(`ssh ${sshOptsQuoted}`)} ${shellSingleQuote(sourceArg)} ${shellSingleQuote(destArg)}`;

    // Read as it arrives: the session's own buffer keeps the head of a long
    // output, and rsync prints its statistics last.
    const output = new RsyncOutputCollector();
    const result = await options.sourceSsh.execCommand(rsyncCmd, {
      signal: options.signal,
      onStdout: output.onStdout,
      onStderr: output.onStderr,
    });
    options.signal?.throwIfAborted();
    if (result.stdout) output.onStdout(result.stdout);
    if (result.stderr) output.onStderr(result.stderr);
    return resolveRsyncExit({
      code: result.code,
      signal: result.signal,
      output: output.finish(),
      allowVanished: options.allowVanished === true,
      failure: 'Ephemeral server-to-server rsync failed',
    });
  } finally {
    if (ownsCredentials && credentials) {
      await cleanupEphemeralCredentials(options.sourceSsh, credentials);
    }
  }
}

/**
 * Ensure a remote directory exists (for versioned destinations).
 */
export async function ensureRemoteDirectory(ssh: SshSession, remotePath: string): Promise<void> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} mkdir -p -- ${remotePathShellWord(remotePath)}`
  );
  if (result.code !== 0 && result.code !== null && result.code !== undefined) {
    throw new Error(`Failed to create remote directory ${remotePath}: ${result.stderr || result.stdout}`);
  }
}

/**
 * List remote version directories (YYYY-MM-DD_HH-mm-ss) and delete oldest beyond keep count.
 */
export async function cleanupRemoteOldVersions(
  ssh: SshSession,
  baseDir: string,
  versionsToKeep: number
): Promise<void> {
  const list = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} ls -1 -- ${remotePathShellWord(baseDir)} 2>/dev/null || true`
  );
  const dirs = (list.stdout || '')
    .split('\n')
    .map((s) => s.trim())
    .filter((name) => /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/.test(name))
    .sort()
    .reverse();

  if (dirs.length <= versionsToKeep) {
    return;
  }

  for (const dir of dirs.slice(versionsToKeep)) {
    const full = `${baseDir.replace(/\/+$/, '')}/${dir}`;
    console.log(`Deleting old remote backup version: ${full}`);
    await ssh.execCommand(`${REMOTE_STANDARD_PATH} rm -rf -- ${remotePathShellWord(full)}`);
  }
}

/**
 * Portable command to list top-level files with mtime epoch seconds.
 *
 * `find -printf` is GNU-only; BusyBox find (Alpine, many NAS boxes, OpenWrt)
 * rejects it. `stat -c` is supported by both GNU coreutils and BusyBox, and
 * running `find .` after `cd` keeps the output as `./<name>` so names may
 * contain spaces or quotes (line-based parsing cannot represent newlines).
 */
export function buildRemoteFileListCommand(destinationPath: string): string {
  return `${REMOTE_STANDARD_PATH} cd ${remotePathShellWord(
    destinationPath
  )} && find . -maxdepth 1 -type f -exec stat -c '%Y %n' {} +`;
}

export type ParsedRemoteFileListing = {
  files: FileCandidate[];
  /** Non-empty lines that did not look like `<epoch> <path>`. */
  invalidLines: number;
};

/** Parse `stat -c '%Y %n'` output produced by `buildRemoteFileListCommand`. */
export function parseRemoteFileListing(stdout: string): ParsedRemoteFileListing {
  const files: FileCandidate[] = [];
  let invalidLines = 0;

  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const space = line.indexOf(' ');
    if (space <= 0) {
      invalidLines += 1;
      continue;
    }
    const epoch = Number(line.slice(0, space));
    if (!Number.isFinite(epoch) || epoch < 0) {
      invalidLines += 1;
      continue;
    }
    let name = line.slice(space + 1);
    if (name.startsWith('./')) name = name.slice(2);
    if (!name || name.endsWith('/')) {
      invalidLines += 1;
      continue;
    }
    files.push({ name, mtimeMs: epoch * 1000 });
  }

  return { files, invalidLines };
}

export type RemoteFileListing = {
  ok: boolean;
  /** Backup archives directly under the destination. */
  files: FileCandidate[];
  invalidLines: number;
  error?: string;
};

/**
 * List backup artifacts for age-based file retention on a remote destination.
 * Shared by the cleanup run and the retention preview.
 */
export async function listRemoteArtifactFiles(
  ssh: SshSession,
  destinationPath: string
): Promise<RemoteFileListing> {
  const list = await ssh.execCommand(buildRemoteFileListCommand(destinationPath));
  if (list.code !== 0) {
    return {
      ok: false,
      files: [],
      invalidLines: 0,
      error: (list.stderr || list.stdout || '').trim() || undefined,
    };
  }

  const { files, invalidLines } = parseRemoteFileListing(list.stdout || '');
  return {
    ok: true,
    files: files.filter((file) => isBackupArtifactFileName(file.name)),
    invalidLines,
  };
}

/**
 * Age-based file retention on a remote destination directory.
 */
export async function cleanupRemoteOldFiles(
  ssh: SshSession,
  destinationPath: string,
  maxAge: number,
  unit: 'days' | 'months',
  minKeep: number,
  listSourceNames?: SourceNamesLister,
  foreignNames?: ReadonlySet<string>
): Promise<FileCleanupResult> {
  const listing = await listRemoteArtifactFiles(ssh, destinationPath);
  if (!listing.ok) {
    console.warn(
      `File retention: could not list remote files in ${destinationPath}` +
        `${listing.error ? `: ${listing.error}` : ''}. Skipping age-based cleanup.`
    );
    return { deleted: [], failures: [] };
  }

  if (listing.invalidLines > 0) {
    console.warn(
      `File retention: ignored ${listing.invalidLines} unparseable line(s) while listing ` +
        `${destinationPath}. Remote find/stat output may be unsupported.`
    );
  }

  const files = foreignNames
    ? listing.files.filter((file) => !foreignNames.has(file.name))
    : listing.files;
  const omittedForeign = foreignNames
    ? listing.files
        .filter((file) => foreignNames.has(file.name))
        .map((file) => file.name)
        .sort()
    : [];
  const { delete: toDelete } = await planFileRetentionWithSource(
    files,
    { maxAge, unit, minKeep },
    listSourceNames
  );

  const deleted: string[] = [];
  const failures: string[] = [];
  for (const name of toDelete) {
    const full = `${destinationPath.replace(/\/+$/, '')}/${name}`;
    console.log(`Deleting old remote backup file (retention): ${name}`);
    const removed = await ssh.execCommand(
      `${REMOTE_STANDARD_PATH} rm -f -- ${remotePathShellWord(full)}`
    );
    if (removed.code === 0) {
      deleted.push(name);
    } else {
      const detail = (removed.stderr || removed.stdout || '').trim();
      failures.push(
        `could not delete ${name}: ${detail || `exit ${removed.code ?? 'unknown'}`}`
      );
    }
  }

  const result: FileCleanupResult = { deleted, failures };
  if (foreignNames) result.omittedForeign = omittedForeign;
  return result;
}

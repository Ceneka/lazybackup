import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Writable } from 'stream';
import { promisify } from 'util';
import type { ArchiveNameGuard } from '@/lib/backup/archive-names';
import {
  restoreInputStreamOptions,
  type RestoreArtifactInput,
} from '@/lib/backup/restore-input';
import {
  ArchiveSelfTestError,
  createArtifactInspector,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import { evaluateSourceTarExit } from '@/lib/backup/full-tar-dedup-path';
import { busyboxTarExcludes } from './volume-excludes';
import {
  BUSYBOX_OWNER_ID_LIMIT,
  buildDockerVolumeOwnerFixScript,
  VolumeOwnerRecords,
} from './volume-owners';
import {
  buildVolumeStateCommand,
  LIST_VOLUME_SCRIPT,
  parseVolumeState,
  scanVolumeArchive,
  VolumeConflictSink,
  volumeConflictMessage,
} from './volume-restore-check';
import {
  streamCommandOutputToFile,
  streamCommandOutputToStream,
  streamFileToCommandInput,
  streamFileToRemoteCommand,
  streamRemoteCommandToFile,
  streamRemoteCommandToStream,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import type { SshSession } from '@/lib/ssh/session';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

const execFileAsync = promisify(execFile);

/** Docker volume names: start with alphanumeric, then alnum / _ . - */
export const DOCKER_VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const HELPER_IMAGE = 'alpine';

export function isValidDockerVolumeName(name: string): boolean {
  return DOCKER_VOLUME_NAME_RE.test(name);
}

/** A command is failed on non-zero exit **or** when it was killed by a signal. */
function commandFailed(result: {
  code?: number | null;
  signal?: string | null;
}): boolean {
  if (result.signal) return true;
  return result.code !== 0 && result.code !== null && result.code !== undefined;
}

export function assertValidDockerVolumeName(name: string): void {
  if (!isValidDockerVolumeName(name)) {
    throw new Error(
      `Invalid Docker volume name: ${name}. Names must match ${DOCKER_VOLUME_NAME_RE}`
    );
  }
}

/** BusyBox tar `--exclude` args with rsync's meaning (see volume-excludes.ts). */
export function buildTarExcludeArgs(excludePatterns: string[] = []): string {
  return busyboxTarExcludes(excludePatterns)
    .map((pattern) => `--exclude=${shellSingleQuote(pattern)}`)
    .join(' ');
}

/** Progress lines of `docker run` pulling the helper image. */
const DOCKER_PULL_LINE =
  /^(?:Unable to find image '[^']+' locally|[\w./-]+: Pulling from \S+|[0-9a-f]{12}: (?:Pulling fs layer|Waiting|Verifying Checksum|Download complete|Pull complete|Already exists)|Digest: sha256:[0-9a-f]+|Status: Downloaded newer image for \S+)$/;

/**
 * BusyBox tar exits 1 when a file of a live volume disappears before it is
 * read. That alone is a warning; a short read or any other complaint fails.
 */
export function acceptVolumeTarExit(result: { code: number; stderr: string }): string | null {
  const stderr = result.stderr
    .split(/\r?\n/)
    .filter((line) => !DOCKER_PULL_LINE.test(line))
    .join('\n');
  const policy = evaluateSourceTarExit(result.code, null, stderr);
  if (!policy.ok) return null;
  const shown = policy.warnings.slice(0, MAX_PACK_WARNINGS);
  const more = policy.warnings.length - shown.length;
  return [...shown, ...(more > 0 ? [`… and ${more} more warnings`] : [])].join('\n');
}

const MAX_PACK_WARNINGS = 20;
const volumePackPolicy = { acceptExit: acceptVolumeTarExit, stderrLimit: 1024 * 1024 };

/**
 * Pack a named volume to stdout (`tar czf -`) so the archive can be streamed to
 * the LazyBackup host. Nothing is written to the source's `/tmp` and the helper
 * container has no bind mount.
 */
export function buildPackDockerVolumeCommand(
  volumeName: string,
  excludePatterns: string[] = []
): string {
  assertValidDockerVolumeName(volumeName);
  const excludeArgs = buildTarExcludeArgs(excludePatterns);
  // `docker run -v/--mount` auto-creates a missing named volume, so a renamed
  // or mistyped volume would pack an empty directory and look successful.
  // Re-inspect inside the same shell (defense in depth) and use --mount with
  // volume-nocopy so the helper container never seeds the volume from the image.
  // No pipe: docker exits with tar's status, and ssh forwards that exit code.
  return [
    REMOTE_STANDARD_PATH,
    `docker volume inspect ${shellSingleQuote(volumeName)} >/dev/null`,
    '&&',
    REMOTE_STANDARD_PATH,
    'docker run --rm',
    `--mount ${shellSingleQuote(`type=volume,source=${volumeName},target=/data,readonly,volume-nocopy`)}`,
    HELPER_IMAGE,
    'env LC_ALL=C tar czf -',
    excludeArgs,
    '-C /data .',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Run a listing script inside the volume root with the same read-only mount as
 * the pack command (a missing volume fails instead of being created).
 */
export function buildListDockerVolumeFilesCommand(volumeName: string, script: string): string {
  assertValidDockerVolumeName(volumeName);
  return [
    REMOTE_STANDARD_PATH,
    `docker volume inspect ${shellSingleQuote(volumeName)} >/dev/null`,
    '&&',
    REMOTE_STANDARD_PATH,
    'docker run --rm -w /data',
    `--mount ${shellSingleQuote(`type=volume,source=${volumeName},target=/data,readonly,volume-nocopy`)}`,
    HELPER_IMAGE,
    `sh -c ${shellSingleQuote(script)}`,
  ].join(' ');
}

export type DockerVolumeRestoreScriptOptions = {
  /**
   * Selective restore: keep the existing volume root and existing ancestor
   * directories' metadata unchanged (the filtered tar omits those entries).
   */
  preserveExistingMetadata?: boolean;
  /** Relative ancestor directories (under /data) to snapshot/restore as well. */
  preserveDirs?: readonly string[];
};

function preserveDockerVolumeRestoreScript(): string {
  return [
    'tar_extra=""',
    'if tar --help 2>&1 | grep -q -- --no-absolute-names; then tar_extra=--no-absolute-names; fi',
    '{',
    '  om=$(stat -c %a -- /data 2>/dev/null || true)',
    '  ou=$(stat -c %u -- /data 2>/dev/null || true)',
    '  og=$(stat -c %g -- /data 2>/dev/null || true)',
    '  ot=$(stat -c %Y -- /data 2>/dev/null || true)',
    '  meta=/tmp/lb-dir-meta',
    '  : > "$meta"',
    '  for rel in "$@"; do',
    '    if [ -z "$rel" ]; then target=/data; else target="/data/$rel"; fi',
    '    if [ -d "$target" ] && [ ! -L "$target" ]; then',
    '      m=$(stat -c %a -- "$target" 2>/dev/null || true)',
    '      u=$(stat -c %u -- "$target" 2>/dev/null || true)',
    '      g=$(stat -c %g -- "$target" 2>/dev/null || true)',
    '      t=$(stat -c %Y -- "$target" 2>/dev/null || true)',
    '      if [ -n "$m" ] && [ -n "$u" ] && [ -n "$g" ] && [ -n "$t" ]; then',
    `        b=$(printf "%s" "$rel" | base64 | tr -d '\\n')`,
    `        printf "P %s %s %s %s %s\\n" "$b" "$m" "$u" "$g" "$t" >> "$meta"`,
    '      else',
    '        echo A >> "$meta"',
    '      fi',
    '    else',
    '      echo A >> "$meta"',
    '    fi',
    '  done',
    '  tar xzf - $tar_extra -C /data',
    '  rc=$?',
    '  exec 3< "$meta"',
    '  for rel in "$@"; do',
    '    IFS=" " read -r tag b64 mode uid gid mtime <&3 || tag=A',
    '    if [ "$tag" = "P" ]; then',
    `      rel2=$(printf "%s" "$b64" | base64 -d 2>/dev/null || true)`,
    '      if [ -z "$rel2" ]; then target=/data; else target="/data/$rel2"; fi',
    '      chown "$uid:$gid" -- "$target" 2>/dev/null || true',
    '      chmod "$mode" -- "$target" 2>/dev/null || true',
    '      touch -d "@$mtime" -- "$target" 2>/dev/null || true',
    '    fi',
    '  done',
    '  exec 3<&-',
    '  rm -f "$meta"',
    '  if [ -n "$om" ] && [ -n "$ou" ] && [ -n "$og" ] && [ -n "$ot" ]; then',
    '    chown "$ou:$og" -- /data 2>/dev/null || true',
    '    chmod "$om" -- /data 2>/dev/null || true',
    '    touch -d "@$ot" -- /data 2>/dev/null || true',
    '  fi',
    '  exit $rc',
    '}',
  ].join('\n');
}

/**
 * Alpine-side script for volume restore: extract the tar stream from stdin.
 * Member safety (absolute paths / `..` traversal) is validated on the LazyBackup
 * host before streaming, because stdin can only be read once.
 */
export function buildDockerVolumeRestoreScript(
  options: DockerVolumeRestoreScriptOptions = {}
): string {
  if (!options.preserveExistingMetadata) {
    return [
      'tar_extra=""',
      '&&',
      'if tar --help 2>&1 | grep -q -- --no-absolute-names; then tar_extra=--no-absolute-names; fi',
      '&&',
      'tar xzf - $tar_extra -C /data',
    ].join(' ');
  }
  return preserveDockerVolumeRestoreScript();
}

export function buildRestoreDockerVolumeCommand(
  volumeName: string,
  options: DockerVolumeRestoreScriptOptions = {}
): string {
  assertValidDockerVolumeName(volumeName);
  const preserve = options.preserveExistingMetadata === true;
  const dirArgs = preserve
    ? (options.preserveDirs ?? []).filter(Boolean).map((item) => shellSingleQuote(item)).join(' ')
    : '';
  // `-i` keeps stdin attached so `tar xzf -` receives the streamed artifact.
  // The volume is created first on purpose: restore into a missing volume is
  // allowed, unlike packing.
  const shellArgs = preserve ? ` sh${dirArgs ? ` ${dirArgs}` : ''}` : '';
  const inner = [
    `docker volume create ${shellSingleQuote(volumeName)} >/dev/null`,
    '&&',
    'docker run --rm -i',
    `--mount ${shellSingleQuote(`type=volume,source=${volumeName},target=/data`)}`,
    HELPER_IMAGE,
    'sh -c',
    `${shellSingleQuote(buildDockerVolumeRestoreScript(options))}${shellArgs}`,
  ].join(' ');

  return `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(inner)}`;
}

/**
 * Second alpine helper: applies exact owners (and setuid/setgid modes chown
 * clears) for members BusyBox tar truncated, reading the host's record stream
 * from stdin. The volume is mounted at /data and is the working directory.
 */
export function buildRestoreDockerVolumeOwnersCommand(volumeName: string): string {
  assertValidDockerVolumeName(volumeName);
  const inner = [
    'docker run --rm -i -w /data',
    `--mount ${shellSingleQuote(`type=volume,source=${volumeName},target=/data`)}`,
    HELPER_IMAGE,
    'sh -c',
    shellSingleQuote(buildDockerVolumeOwnerFixScript()),
  ].join(' ');
  return `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(inner)}`;
}

function dockerVolumeOwnerFixError(volumeName: string, count: number, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `The files were extracted into Docker volume ${volumeName}, but applying exact owners to ${count} restored member(s) with uid/gid above ${BUSYBOX_OWNER_ID_LIMIT} failed: ${detail}. The data is restored; their owners (and any setuid/setgid modes) were not applied.`
  );
}

function dockerVolumeOwnerFixNote(count: number): string {
  return `Applied exact uid/gid to ${count} restored member(s) with ids above ${BUSYBOX_OWNER_ID_LIMIT} (second helper pass).`;
}

export async function assertDockerAvailable(ssh: SshSession): Promise<void> {
  const result = await ssh.execCommand(`${REMOTE_STANDARD_PATH} docker info`);
  if (commandFailed(result)) {
    const detail = (result.stderr || result.stdout || 'docker info failed').trim();
    throw new Error(
      `Docker is not available on the remote host (is the daemon running and is this user in the docker group?). ${detail}`
    );
  }
}

const MISSING_VOLUME_RE = /no such volume/i;

function missingVolumeError(volumeName: string, hostLabel: string): Error {
  return new Error(
    `Docker volume "${volumeName}" was not found on ${hostLabel}. Backups are not created for missing volumes.`
  );
}

/**
 * Fail when a named volume is missing. `docker run -v/--mount` auto-creates a
 * named volume, so packing without this check would silently archive an empty
 * directory and report a green (86-byte) backup.
 */
export async function assertDockerVolumeExists(
  ssh: SshSession,
  volumeName: string,
  hostLabel = 'the source server'
): Promise<void> {
  assertValidDockerVolumeName(volumeName);
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} docker volume inspect ${shellSingleQuote(volumeName)}`
  );
  if (!commandFailed(result)) return;

  const detail = (result.stderr || result.stdout || '').trim();
  if (!detail || MISSING_VOLUME_RE.test(detail)) {
    throw missingVolumeError(volumeName, hostLabel);
  }
  throw new Error(`Failed to inspect Docker volume ${volumeName} on ${hostLabel}: ${detail}`);
}

export async function listDockerVolumes(ssh: SshSession): Promise<string[]> {
  await assertDockerAvailable(ssh);
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} docker volume ls --format '{{.Name}}'`
  );
  if (commandFailed(result)) {
    const detail = (result.stderr || result.stdout || 'docker volume ls failed').trim();
    throw new Error(`Failed to list Docker volumes: ${detail}`);
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export type PackDockerVolumeResult = {
  /** Archive on this host (caller picks the temp path). */
  localArchivePath: string;
  bytes: number;
  stderr: string;
  /** Hash + self-test computed on the streamed bytes (single pass). */
  inspection: ArtifactInspection;
};

/**
 * Stream a remote volume's tar.gz straight to a local file over SSH.
 * Fails without creating a (partial) archive when the volume is missing or tar
 * exits non-zero; no temp directory is created on the source server.
 */
export async function packDockerVolume(options: {
  ssh: SshSession;
  volumeName: string;
  outputPath: string;
  target: SshCommandTarget;
  excludePatterns?: string[];
  hostLabel?: string;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  /** Cap the receive rate in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Archive name used by the single-pass self-test (omitted = hash only). */
  archiveName?: string;
}): Promise<PackDockerVolumeResult> {
  const { ssh, volumeName, outputPath, target } = options;
  assertValidDockerVolumeName(volumeName);
  await assertDockerAvailable(ssh);
  await assertDockerVolumeExists(
    ssh,
    volumeName,
    options.hostLabel ?? 'the source server'
  );

  try {
    const inspector = createArtifactInspector(options.archiveName ?? '');
    const streamed = await streamRemoteCommandToFile({
      ...target,
      remoteCommand: buildPackDockerVolumeCommand(
        volumeName,
        options.excludePatterns ?? []
      ),
      outputPath,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      outputTransform: inspector,
      ...volumePackPolicy,
    });
    const inspection = await inspector.result();
    return {
      localArchivePath: outputPath,
      bytes: streamed.bytes,
      stderr: streamed.stderr,
      inspection,
    };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) {
      await fs.rm(outputPath, { force: true }).catch(() => undefined);
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to pack Docker volume ${volumeName}: ${detail}`);
  }
}

export type StreamDockerVolumeResult = {
  /** gzip bytes written into the sink. */
  bytes: number;
  stderr: string;
  /** Hash + self-test computed on the streamed bytes (single pass). */
  inspection: ArtifactInspection;
};

/**
 * Like {@link packDockerVolume}, but pipes the remote `tar czf -` into `sink`
 * (deduplicated landing, no archive file on this host). Resolves only after
 * the remote command exited 0 and the tar.gz self-test passed.
 */
export async function streamDockerVolume(options: {
  ssh: SshSession;
  volumeName: string;
  sink: Writable;
  target: SshCommandTarget;
  excludePatterns?: string[];
  hostLabel?: string;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  bandwidthLimitKbps?: number | null;
  archiveName?: string;
}): Promise<StreamDockerVolumeResult> {
  const { ssh, volumeName, target } = options;
  assertValidDockerVolumeName(volumeName);
  await assertDockerAvailable(ssh);
  await assertDockerVolumeExists(
    ssh,
    volumeName,
    options.hostLabel ?? 'the source server'
  );
  try {
    const inspector = createArtifactInspector(options.archiveName ?? '');
    const streamed = await streamRemoteCommandToStream({
      ...target,
      remoteCommand: buildPackDockerVolumeCommand(volumeName, options.excludePatterns ?? []),
      outputStream: options.sink,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      outputTransform: inspector,
      ...volumePackPolicy,
    });
    const inspection = await inspector.result();
    return { bytes: streamed.bytes, stderr: streamed.stderr, inspection };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to pack Docker volume ${volumeName}: ${detail}`);
  }
}

export type RestoreDockerVolumeResult = {
  stderr: string;
  /** Warnings for the restore log (running containers, skipped checks). */
  notes: string[];
};

/**
 * A restore artifact failed validation (or could not be parsed) before any
 * byte was streamed into the volume. Typed so the restore entry point can map
 * it to "not restorable" instead of a generic write failure.
 */
export class DockerVolumeArchiveError extends Error {
  override name = 'DockerVolumeArchiveError';
}

/**
 * Volume restores stream stdin, so the archive can only be read once. Validate
 * every member on this host first (`volume-restore-check.ts`). For a stream
 * input this is one full pass over the chunk store: the restore only starts
 * after it ended cleanly (including the final size/content check).
 */
async function assertSafeDockerVolumeArchive(
  input: RestoreArtifactInput,
  signal?: AbortSignal
): Promise<{ names: ArchiveNameGuard; owners: VolumeOwnerRecords }> {
  signal?.throwIfAborted();
  const owners = new VolumeOwnerRecords();
  let names: ArchiveNameGuard;
  try {
    names = await scanVolumeArchive(input, signal, {
      onOwnerRecord: (record) => owners.add(record),
    });
    signal?.throwIfAborted();
  } catch (error) {
    await owners.dispose();
    if (signal?.aborted) throw error;
    throw new DockerVolumeArchiveError(
      `archive failed the safe-extract check: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  try {
    await owners.finishWriting();
  } catch (error) {
    await owners.dispose();
    throw error;
  }
  return { names, owners };
}

/**
 * Look at the volume before extracting: a path that is a folder on one side
 * only would stop tar halfway, so refuse it while nothing has changed. Returns
 * notes for the restore log. A volume that cannot be listed is only noted.
 */
async function checkVolumeBeforeRestore(options: {
  volumeName: string;
  names: ArchiveNameGuard;
  runShell: (command: string) => Promise<{ stdout: string }>;
  listTo: (command: string, sink: Writable) => Promise<unknown>;
  onNote?: (line: string) => void;
  signal?: AbortSignal;
}): Promise<string[]> {
  const { volumeName, names, signal } = options;
  const state = parseVolumeState(
    (await options.runShell(`${REMOTE_STANDARD_PATH}; ${buildVolumeStateCommand(volumeName)}`)).stdout
  );
  signal?.throwIfAborted();
  if (!state.exists) return [];
  const notes: string[] = [];
  const note = (line: string) => {
    notes.push(line);
    options.onNote?.(line);
  };
  if (state.usedBy.length > 0) {
    const shown = state.usedBy.slice(0, 10).join(', ');
    const more = state.usedBy.length > 10 ? ` and ${state.usedBy.length - 10} more` : '';
    note(
      `Warning: volume ${volumeName} is in use by running container(s): ${shown}${more}. They see files change during the restore and may overwrite them; stop them first for a consistent result.`
    );
  }
  const conflicts = new VolumeConflictSink(names);
  const inner = [
    'docker run --rm',
    `--mount ${shellSingleQuote(`type=volume,source=${volumeName},target=/data,readonly,volume-nocopy`)}`,
    HELPER_IMAGE,
    'sh -c',
    shellSingleQuote(LIST_VOLUME_SCRIPT),
  ].join(' ');
  try {
    await options.listTo(`${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(inner)}`, conflicts);
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    note(`Note: could not list volume ${volumeName} to look for conflicts first: ${detail}`);
  }
  if (conflicts.count > 0) {
    throw new DockerVolumeArchiveError(volumeConflictMessage(volumeName, conflicts));
  }
  return notes;
}

function volumeRestoreError(volumeName: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `Failed to restore Docker volume ${volumeName}: ${detail}. The volume may be partially restored: fix the cause above, then restore again (into a new volume to start clean).`
  );
}

/**
 * Stream a local .tar.gz into a Docker volume on a remote host over SSH.
 * The volume is created when missing (restore semantics); the artifact never
 * lands in a remote temp directory.
 */
export async function restoreDockerVolume(options: {
  ssh: SshSession;
  volumeName: string;
  /** Local archive file, or a reopenable stream (verify pass, then extract pass). */
  input: RestoreArtifactInput;
  target: SshCommandTarget;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  /** Called with each note before anything is written. */
  onNote?: (line: string) => void;
  preserveExistingMetadata?: boolean;
  preserveDirs?: readonly string[];
}): Promise<RestoreDockerVolumeResult> {
  const { ssh, volumeName, input, target } = options;
  assertValidDockerVolumeName(volumeName);
  // Always validate here (not in a caller) so no future caller can skip it.
  options.signal?.throwIfAborted();
  const { names, owners } = await assertSafeDockerVolumeArchive(input, options.signal);
  try {
    options.signal?.throwIfAborted();
    await assertDockerAvailable(ssh);
    const notes = await checkVolumeBeforeRestore({
      volumeName,
      names,
      runShell: (command) =>
        ssh.execCommand(command, options.signal ? { signal: options.signal } : undefined),
      listTo: (remoteCommand, outputStream) =>
        streamRemoteCommandToStream({
          ...target,
          remoteCommand,
          outputStream,
          signal: options.signal,
          spawnImpl: options.spawnImpl,
        }),
      onNote: options.onNote,
      signal: options.signal,
    });

    let streamed: { stderr: string };
    try {
      streamed = await streamFileToRemoteCommand({
        ...target,
        remoteCommand: buildRestoreDockerVolumeCommand(volumeName, {
          preserveExistingMetadata: options.preserveExistingMetadata,
          preserveDirs: options.preserveDirs,
        }),
        ...restoreInputStreamOptions(input, options.signal),
        signal: options.signal,
        spawnImpl: options.spawnImpl,
      });
    } catch (error) {
      throw volumeRestoreError(volumeName, error);
    }
    options.signal?.throwIfAborted();
    if (owners.count > 0) {
      try {
        await streamFileToRemoteCommand({
          ...target,
          remoteCommand: buildRestoreDockerVolumeOwnersCommand(volumeName),
          inputStream: owners.protocolStream(options.signal),
          inputLabel: 'volume owner records',
          signal: options.signal,
          spawnImpl: options.spawnImpl,
        });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        throw dockerVolumeOwnerFixError(volumeName, owners.count, error);
      }
      const note = dockerVolumeOwnerFixNote(owners.count);
      notes.push(note);
      options.onNote?.(note);
    }
    return { stderr: streamed.stderr, notes };
  } finally {
    await owners.dispose();
  }
}

export async function cleanupRemoteDir(ssh: SshSession, remoteDir: string): Promise<void> {
  if (!remoteDir.startsWith('/tmp/lazybackup-')) {
    throw new Error(`Refusing to delete unexpected remote path: ${remoteDir}`);
  }
  await ssh.execCommand(`rm -rf ${shellSingleQuote(remoteDir)}`);
}

export async function checkRemoteDockerAvailable(ssh: SshSession): Promise<boolean> {
  try {
    await assertDockerAvailable(ssh);
    return true;
  } catch {
    return false;
  }
}

export type DockerShellRunner = (command: string) => Promise<{
  stdout: string;
  stderr: string;
  code: number;
}>;

export async function execLocalSh(
  command: string,
  options?: { timeoutMs?: number }
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
}> {
  try {
    const { stdout, stderr } = await execFileAsync('sh', ['-c', command], {
      maxBuffer: 20 * 1024 * 1024,
      ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
    });
    return { stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: number | string | null;
      killed?: boolean;
    };
    const stderr = String(e.stderr || e.message || 'command failed');
    const detail = e.killed ? `timed out: ${stderr}` : stderr;
    return {
      stdout: String(e.stdout || ''),
      stderr: detail,
      code: typeof e.code === 'number' && e.code !== 0 ? e.code : 1,
    };
  }
}

/**
 * Shell output meaning the Docker CLI binary itself is missing (for source
 * installs or custom images without it), as opposed to a CLI that cannot
 * reach the daemon. Must not match daemon / permission errors.
 */
const DOCKER_CLI_MISSING_RE =
  /(?:^|[\s:])"?docker"?:\s*(?:command\s+)?not\s+found|exec:\s*"?docker"?:\s*executable file not found in \$?\{?PATH\}?/i;

export function isDockerCliMissing(detail: string): boolean {
  return DOCKER_CLI_MISSING_RE.test(detail);
}

export type DockerUnavailableCode = 'docker_cli_missing' | 'docker_unreachable';

export class DockerUnavailableError extends Error {
  readonly code: DockerUnavailableCode;
  name = 'DockerUnavailableError';

  constructor(message: string, code: DockerUnavailableCode) {
    super(message);
    this.code = code;
  }
}

const DOCKER_CLI_MISSING_MESSAGE =
  'The Docker CLI is not installed in this environment, so LazyBackup cannot use Docker on this host. Install the Docker CLI, or add this host as a Server over SSH instead.';

/** Shared fix for a local Docker CLI that cannot reach the daemon. */
export const LOCAL_DOCKER_SOCKET_HINT =
  'If LazyBackup runs in a container, mount the host Docker socket: add -v /var/run/docker.sock:/var/run/docker.sock to docker run, or add - /var/run/docker.sock:/var/run/docker.sock under volumes in docker-compose.yml. The socket gives control of the whole host, so only mount it on an instance that has a password and is not reachable from the internet. Or add this machine as a Server over SSH instead.';

const DOCKER_SOCKET_PERMISSION_HINT =
  'Docker reported permission denied on the socket; the LazyBackup process must be allowed to use it. The official image runs as root, so check a non-root --user, rootless Docker, or the socket permissions.';

const DOCKER_DAEMON_UNAVAILABLE_RE =
  /(?:cannot|failed to) connect to the docker (?:daemon|API)|Is the docker daemon running|error during connect|dial unix .*docker\.sock: connect|permission denied while trying to connect to the docker (?:daemon socket|API)/i;

/** One clear local Docker failure message for UI, Validate, dumps and tests. */
export function formatLocalDockerUnavailable(detail: string): string {
  const text = detail.trim();
  if (isDockerCliMissing(text)) return DOCKER_CLI_MISSING_MESSAGE;
  const parts = ['Docker is not available on this host.', LOCAL_DOCKER_SOCKET_HINT];
  if (/permission denied/i.test(text)) parts.push(DOCKER_SOCKET_PERMISSION_HINT);
  if (text) parts.push(`Docker said: ${text}`);
  return parts.join(' ');
}

/**
 * Translate a shell error from a local `docker` command only when it means the
 * CLI or daemon is unavailable (not a missing container or other daemon error).
 */
export function localDockerFailureMessage(detail: string): string | null {
  const text = detail.trim();
  if (!text) return null;
  if (isDockerCliMissing(text) || DOCKER_DAEMON_UNAVAILABLE_RE.test(text)) {
    return formatLocalDockerUnavailable(text);
  }
  return null;
}

export async function assertLocalDockerAvailable(
  runShell: DockerShellRunner = execLocalSh
): Promise<void> {
  const result = await runShell(`${REMOTE_STANDARD_PATH} docker info`);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || 'docker info failed').trim();
    const message = formatLocalDockerUnavailable(detail);
    throw new DockerUnavailableError(
      message,
      isDockerCliMissing(detail) ? 'docker_cli_missing' : 'docker_unreachable'
    );
  }
}

/** Local mirror of `assertDockerVolumeExists` (same auto-create hazard). */
export async function assertLocalDockerVolumeExists(
  volumeName: string,
  hostLabel = 'this host',
  runShell: DockerShellRunner = execLocalSh
): Promise<void> {
  assertValidDockerVolumeName(volumeName);
  const result = await runShell(
    `${REMOTE_STANDARD_PATH} docker volume inspect ${shellSingleQuote(volumeName)}`
  );
  if (result.code === 0) return;

  const detail = (result.stderr || result.stdout || '').trim();
  if (!detail || MISSING_VOLUME_RE.test(detail)) {
    throw missingVolumeError(volumeName, hostLabel);
  }
  throw new Error(`Failed to inspect Docker volume ${volumeName} on ${hostLabel}: ${detail}`);
}

export async function checkLocalDockerAvailable(): Promise<boolean> {
  try {
    await assertLocalDockerAvailable();
    return true;
  } catch {
    return false;
  }
}

function parseDockerNameList(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export async function listLocalDockerVolumes(): Promise<string[]> {
  await assertLocalDockerAvailable();
  const result = await execLocalSh(
    `${REMOTE_STANDARD_PATH} docker volume ls --format '{{.Name}}'`
  );
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || 'docker volume ls failed').trim();
    throw new Error(`Failed to list Docker volumes: ${detail}`);
  }
  return parseDockerNameList(result.stdout);
}

export type PackLocalDockerVolumeResult = {
  localArchivePath: string;
  /** Temp directory created for the archive (`null` when the caller supplied `outputPath`). */
  localTmpDir: string | null;
  bytes: number;
  stderr: string;
  /** Hash + self-test computed on the streamed bytes (single pass). */
  inspection: ArtifactInspection;
};

/**
 * Pack a named volume on this host via the alpine helper and write the tar
 * stream to a local temp file. No bind mount is used, so this also works when
 * LazyBackup runs in a container and only `/var/run/docker.sock` is mounted
 * (the host daemon cannot see the app container's `/tmp`).
 *
 * `outputPath` streams straight to a caller-provided path (a local backup
 * destination), avoiding a second copy through `os.tmpdir()`.
 */
export async function packDockerVolumeLocal(
  volumeName: string,
  excludePatterns: string[] = [],
  runShell: DockerShellRunner = execLocalSh,
  options?: {
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
    outputPath?: string;
    /** Archive name used by the single-pass self-test (omitted = hash only). */
    archiveName?: string;
  }
): Promise<PackLocalDockerVolumeResult> {
  assertValidDockerVolumeName(volumeName);
  await assertLocalDockerAvailable(runShell);
  await assertLocalDockerVolumeExists(volumeName, 'this host', runShell);

  const localTmpDir = options?.outputPath
    ? null
    : await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-'));
  const localArchivePath =
    options?.outputPath ?? path.join(localTmpDir!, `${volumeName}.tar.gz`);
  try {
    const inspector = createArtifactInspector(options?.archiveName ?? '');
    const streamed = await streamCommandOutputToFile({
      argv: ['sh', '-c', buildPackDockerVolumeCommand(volumeName, excludePatterns)],
      outputPath: localArchivePath,
      signal: options?.signal,
      spawnImpl: options?.spawnImpl,
      label: 'Docker volume pack',
      outputTransform: inspector,
      ...volumePackPolicy,
    });
    const inspection = await inspector.result();
    return {
      localArchivePath,
      localTmpDir,
      bytes: streamed.bytes,
      stderr: streamed.stderr,
      inspection,
    };
  } catch (error) {
    if (localTmpDir) {
      await fs.rm(localTmpDir, { recursive: true, force: true }).catch(() => {});
    } else {
      await fs.rm(localArchivePath, { force: true }).catch(() => {});
    }
    if (error instanceof ArchiveSelfTestError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to pack Docker volume ${volumeName}: ${detail}`);
  }
}

/**
 * Like {@link packDockerVolumeLocal}, but pipes the alpine helper's tar.gz
 * into `sink` (deduplicated landing, no temp archive). Resolves only after the
 * command exited 0 and the tar.gz self-test passed.
 */
export async function streamDockerVolumeLocal(
  volumeName: string,
  excludePatterns: string[] = [],
  runShell: DockerShellRunner = execLocalSh,
  options: {
    sink: Writable;
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
    archiveName?: string;
  }
): Promise<StreamDockerVolumeResult> {
  assertValidDockerVolumeName(volumeName);
  await assertLocalDockerAvailable(runShell);
  await assertLocalDockerVolumeExists(volumeName, 'this host', runShell);
  try {
    const inspector = createArtifactInspector(options.archiveName ?? '');
    const streamed = await streamCommandOutputToStream({
      argv: ['sh', '-c', buildPackDockerVolumeCommand(volumeName, excludePatterns)],
      outputStream: options.sink,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
      label: 'Docker volume pack',
      outputTransform: inspector,
      ...volumePackPolicy,
    });
    const inspection = await inspector.result();
    return { bytes: streamed.bytes, stderr: streamed.stderr, inspection };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to pack Docker volume ${volumeName}: ${detail}`);
  }
}

/** Stream a local archive into a named volume on this host (creates it if missing). */
export async function restoreDockerVolumeLocal(
  volumeName: string,
  input: RestoreArtifactInput,
  options?: {
    runShell?: DockerShellRunner;
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
    onNote?: (line: string) => void;
    preserveExistingMetadata?: boolean;
    preserveDirs?: readonly string[];
  }
): Promise<RestoreDockerVolumeResult> {
  assertValidDockerVolumeName(volumeName);
  options?.signal?.throwIfAborted();
  const { names, owners } = await assertSafeDockerVolumeArchive(input, options?.signal);
  try {
    options?.signal?.throwIfAborted();
    const runShell = options?.runShell ?? execLocalSh;
    await assertLocalDockerAvailable(runShell);
    const notes = await checkVolumeBeforeRestore({
      volumeName,
      names,
      runShell,
      listTo: (command, outputStream) =>
        streamCommandOutputToStream({
          argv: ['sh', '-c', command],
          outputStream,
          signal: options?.signal,
          spawnImpl: options?.spawnImpl,
          label: 'Docker volume listing',
        }),
      onNote: options?.onNote,
      signal: options?.signal,
    });

    let streamed: { stderr: string };
    try {
      streamed = await streamFileToCommandInput({
        argv: [
          'sh',
          '-c',
          buildRestoreDockerVolumeCommand(volumeName, {
            preserveExistingMetadata: options?.preserveExistingMetadata,
            preserveDirs: options?.preserveDirs,
          }),
        ],
        ...restoreInputStreamOptions(input, options?.signal),
        signal: options?.signal,
        spawnImpl: options?.spawnImpl,
        label: 'Docker volume restore',
      });
    } catch (error) {
      throw volumeRestoreError(volumeName, error);
    }
    options?.signal?.throwIfAborted();
    if (owners.count > 0) {
      try {
        await streamFileToCommandInput({
          argv: ['sh', '-c', buildRestoreDockerVolumeOwnersCommand(volumeName)],
          inputStream: owners.protocolStream(options?.signal),
          inputLabel: 'volume owner records',
          signal: options?.signal,
          spawnImpl: options?.spawnImpl,
          label: 'Docker volume ownership fix',
        });
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        throw dockerVolumeOwnerFixError(volumeName, owners.count, error);
      }
      const note = dockerVolumeOwnerFixNote(owners.count);
      notes.push(note);
      options?.onNote?.(note);
    }
    return { stderr: streamed.stderr, notes };
  } finally {
    await owners.dispose();
  }
}

export async function cleanupLocalDockerTmpDir(localDir: string): Promise<void> {
  const resolved = path.resolve(localDir);
  const tmpRoot = path.resolve(os.tmpdir());
  if (
    !resolved.startsWith(tmpRoot + path.sep) ||
    !path.basename(resolved).startsWith('lazybackup-docker-')
  ) {
    throw new Error(`Refusing to delete unexpected local path: ${localDir}`);
  }
  await fs.rm(resolved, { recursive: true, force: true });
}

/**
 * Empty-source guard.
 *
 * An unmounted disk leaves an empty folder behind, and copying an empty folder
 * "works": rsync --delete then wipes the mirror and version retention rotates
 * out every good version. So before a run touches its destination, the source
 * is probed for one included file. When there is none although this backup
 * already stored files in an earlier successful run, the run fails (unless the
 * backup has `allowEmptySource`).
 *
 * The probe stops at the first included regular file or symlink. When it cannot
 * give a sound answer (missing path, unreadable folder, no `find`) it says so
 * and lets the transfer decide: rsync, find and tar fail on those by themselves.
 */
import fs from 'fs/promises';
import path from 'path';
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { and, desc, eq, gt, isNull, like, notLike, or } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { createExcludeMatcher } from '@/lib/backup/exclude-patterns';
import {
  OBJECT_COUNTS_LOG_PREFIX,
  OBJECT_KINDS,
  parseObjectCounts,
  type DatabaseObjectCounts,
} from '@/lib/database/object-counts';
import { parseRestoreSnapshot, type RestoreConfigSnapshot } from './restore-snapshot';
import { expandLocalPath } from '@/lib/backup/local-paths';
import { buildFindPruneExpression } from '@/lib/backup/incremental-path-source';
import { isRsyncUnsafeSymlink } from '@/lib/backup/path-stream-restore';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import { nextS3ContinuationToken, withS3Client } from '@/lib/s3';
import type { S3ProfileConfig } from '@/lib/s3';
import { buildListDockerVolumeFilesCommand } from '@/lib/docker/volumes';
import { applicableVolumeExcludes } from '@/lib/docker/volume-excludes';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import { streamCommandOutput } from '@/lib/ssh/stream-command';

/**
 * How a run counts symlinks in its source: plain rsync/tar tree copies skip
 * links rsync `--safe-links` refuses, archives and Docker volumes keep every
 * link, and S3 tree uploads store no links at all.
 */
export type SourceSymlinkPolicy = 'rsync-safe' | 'all' | 'none';

export type SkippedSymlinkReason = 'outside-source' | 'not-stored';

export type SourceProbe =
  | { state: 'files' }
  | {
      state: 'empty';
      /** Included symlinks this run will not store. */
      skippedSymlinks?: number;
      skippedSymlinkReason?: SkippedSymlinkReason;
    }
  | { state: 'unknown'; reason: string };

export type SourceProbeExec = (
  command: string
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * Names read from the source before giving up: with exclude patterns the shell
 * cannot apply, thousands of excluded names may precede the first included one.
 */
const MAX_PROBE_BYTES = 8 * 1024 * 1024;
const FIND_OK = 'lazybackup-find-exit=0';
const SYMLINK_MARKER = 'lazybackup-symlinks';
const READLINK_FAILED = 'lazybackup-readlink-failed';

function emptyProbe(
  skippedSymlinks: number,
  reason: SkippedSymlinkReason
): SourceProbe {
  return skippedSymlinks > 0
    ? { state: 'empty', skippedSymlinks, skippedSymlinkReason: reason }
    : { state: 'empty' };
}

/**
 * Runs recorded before `source_has_files` existed: an archive of an empty
 * folder is a couple of tar headers (well under this many gzip bytes).
 */
export const LEGACY_EMPTY_ARCHIVE_MAX_BYTES = 512;

export const EMPTY_SOURCE_ERROR_PREFIX = 'Source is empty';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Local folder or file; a symlinked root is followed like rsync does. */
export async function probeLocalSource(
  sourcePath: string,
  excludePatterns: readonly string[],
  signal?: AbortSignal,
  symlinkPolicy: SourceSymlinkPolicy = 'rsync-safe'
): Promise<SourceProbe> {
  const root = path.resolve(sourcePath);
  const isExcluded = createExcludeMatcher(excludePatterns);
  try {
    if (!(await fs.stat(root)).isDirectory()) return { state: 'files' };
  } catch (error) {
    return { state: 'unknown', reason: describeError(error) };
  }
  let unreadable: string | null = null;
  let skippedSymlinks = 0;
  const pending = [''];
  while (pending.length > 0) {
    const relDir = pending.pop()!;
    try {
      // Iterating closes the handle, also on an early return.
      for await (const entry of await fs.opendir(path.join(root, relDir))) {
        signal?.throwIfAborted();
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (isExcluded(rel, entry.isDirectory())) continue;
        if (entry.isDirectory()) pending.push(rel);
        else if (entry.isFile()) return { state: 'files' };
        else if (entry.isSymbolicLink()) {
          if (symlinkPolicy === 'all') return { state: 'files' };
          if (symlinkPolicy === 'none') {
            skippedSymlinks += 1;
            continue;
          }
          let target: string;
          try {
            target = await fs.readlink(path.join(root, rel));
          } catch (error) {
            signal?.throwIfAborted();
            unreadable ??= describeError(error);
            continue;
          }
          if (isRsyncUnsafeSymlink(target, rel)) {
            skippedSymlinks += 1;
            continue;
          }
          return { state: 'files' };
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      unreadable ??= describeError(error);
    }
  }
  if (unreadable) return { state: 'unknown', reason: unreadable };
  return emptyProbe(
    skippedSymlinks,
    symlinkPolicy === 'none' ? 'not-stored' : 'outside-source'
  );
}

/** Shared tail: cap the names and report find's own exit status on stderr. */
function cappedFind(find: string, maxBytes: number): string {
  return `{ ${find}; echo "lazybackup-find-exit=$?" >&2; } | head -c ${maxBytes}`;
}

function probeFromNames(
  result: { code: number | null; stdout: string; stderr: string },
  isExcluded: (rel: string) => boolean,
  maxBytes: number
): SourceProbe {
  const names = result.stdout.split('\0');
  // A name cut by the cap (or trailing noise) is not terminated by a NUL.
  names.pop();
  if (names.some((name) => !isExcluded(name.replace(/^\.\//, '')))) return { state: 'files' };
  if (Buffer.byteLength(result.stdout) >= maxBytes) {
    return { state: 'unknown', reason: 'too many excluded files to check them all' };
  }
  if (result.code === 0 && result.stderr.includes(FIND_OK)) return { state: 'empty' };
  const detail = result.stderr
    .split(/\r?\n/)
    .find((line) => line.trim() && !line.startsWith('lazybackup-find-exit='));
  return { state: 'unknown', reason: detail?.trim() || `exit code ${result.code ?? 'unknown'}` };
}

/**
 * One command on the source server (GNU, BusyBox and BSD find all work; no
 * `-printf`). Regular files come first; then symlinks as NUL-terminated
 * (name, target+newline) pairs. All paths from `find .` start with `./`, so
 * the marker records cannot collide with a real name.
 */
export function buildRemoteSourceProbeCommand(
  remotePath: string,
  excludePatterns: readonly string[],
  maxBytes = MAX_PROBE_BYTES,
  symlinkPolicy: SourceSymlinkPolicy = 'rsync-safe'
): string {
  const word = remotePathShellWord(remotePath);
  const prune = buildFindPruneExpression(excludePatterns);
  if (symlinkPolicy === 'all') {
    const find = `LC_ALL=C find .${prune} \\( -type f -o -type l \\) -print0`;
    // A single-file source always "has files"; `./` + NUL stands for it.
    return (
      `if [ -f ${word} ]; then printf 'file\\0'; ` +
      `else cd -- ${word} && ${cappedFind(find, maxBytes)}; fi`
    );
  }
  const files = `LC_ALL=C find .${prune} -type f -print0`;
  const links =
    `LC_ALL=C find .${prune} -type l -exec sh -c '` +
    'for l; do printf "%s\\0" "$l" || exit 1; ' +
    `readlink "$l" || { printf "${READLINK_FAILED}\\n" >&2; exit 1; }; ` +
    `printf "\\0" || exit 1; done' sh {} +`;
  return (
    `if [ -f ${word} ]; then printf 'file\\0'; ` +
    `else cd -- ${word} && { ${files}; f=$?; printf '${SYMLINK_MARKER}\\0'; ` +
    `${links}; l=$?; printf 'lazybackup-find-exit=%s,%s\\n' "$f" "$l" >&2; } | head -c ${maxBytes}; fi`
  );
}

function probeFromSymlinkListing(
  result: { code: number | null; stdout: string; stderr: string },
  isExcluded: (rel: string) => boolean,
  maxBytes: number,
  symlinkPolicy: Exclude<SourceSymlinkPolicy, 'all'>
): SourceProbe {
  const { stdout, stderr, code } = result;
  const terminated = stdout.endsWith('\0');
  const fields = stdout.split('\0');
  // Drop the empty trailer after a NUL or the partial record a cut left behind.
  fields.pop();
  if (fields[0] === 'file' && !isExcluded('file')) return { state: 'files' };
  let markerSeen = false;
  let skippedSymlinks = 0;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    if (!markerSeen) {
      if (field === SYMLINK_MARKER) {
        markerSeen = true;
        continue;
      }
      if (!field.startsWith('./')) {
        return { state: 'unknown', reason: 'unexpected source probe output' };
      }
      if (!isExcluded(field.slice(2))) return { state: 'files' };
      continue;
    }
    const linkPath = field;
    const targetField = fields[i + 1];
    if (targetField === undefined) {
      return { state: 'unknown', reason: 'source probe output was cut short' };
    }
    i += 1;
    if (!linkPath.startsWith('./') || !targetField.endsWith('\n')) {
      return { state: 'unknown', reason: 'unexpected source probe output' };
    }
    const rel = linkPath.slice(2);
    const target = targetField.slice(0, -1);
    if (isExcluded(rel)) continue;
    if (symlinkPolicy === 'none' || isRsyncUnsafeSymlink(target, rel)) {
      skippedSymlinks += 1;
      continue;
    }
    return { state: 'files' };
  }
  const detail = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('lazybackup-'));
  if (stderr.includes(READLINK_FAILED)) {
    return { state: 'unknown', reason: detail || 'could not read a symbolic link target' };
  }
  if (Buffer.byteLength(stdout) >= maxBytes) {
    return { state: 'unknown', reason: 'too many excluded files to check them all' };
  }
  if (!markerSeen) {
    return {
      state: 'unknown',
      reason: detail || 'source probe output was cut short',
    };
  }
  if (!terminated) return { state: 'unknown', reason: 'source probe output was cut short' };
  const status = /lazybackup-find-exit=(\d+),(\d+)/.exec(stderr);
  if (code !== 0 || !status || status[1] !== '0' || status[2] !== '0') {
    const findStatus = status ? `find exited with status ${status[1]},${status[2]}` : '';
    return {
      state: 'unknown',
      reason: detail || findStatus || `exit code ${code ?? 'unknown'}`,
    };
  }
  return emptyProbe(
    skippedSymlinks,
    symlinkPolicy === 'none' ? 'not-stored' : 'outside-source'
  );
}

export async function probeRemoteSource(
  exec: SourceProbeExec,
  remotePath: string,
  excludePatterns: readonly string[],
  maxBytes = MAX_PROBE_BYTES,
  symlinkPolicy: SourceSymlinkPolicy = 'rsync-safe'
): Promise<SourceProbe> {
  const result = await exec(
    buildRemoteSourceProbeCommand(remotePath, excludePatterns, maxBytes, symlinkPolicy)
  );
  const isExcluded = createExcludeMatcher(excludePatterns);
  if (symlinkPolicy === 'all') {
    return probeFromNames(result, (rel) => isExcluded(rel, false), maxBytes);
  }
  return probeFromSymlinkListing(
    result,
    (rel) => isExcluded(rel, false),
    maxBytes,
    symlinkPolicy
  );
}

/** S3 prefix: folder markers are not files. */
export async function probeS3Source(
  client: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: string,
  excludePatterns: readonly string[],
  signal?: AbortSignal
): Promise<SourceProbe> {
  const normalized = normalizeS3Prefix(prefix);
  const listPrefix = normalized ? `${normalized}/` : '';
  const isExcluded = createExcludeMatcher(excludePatterns);
  const seenTokens = new Set<string>();
  let token: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: listPrefix, ContinuationToken: token }),
      signal ? { abortSignal: signal } : undefined
    );
    for (const object of page.Contents ?? []) {
      if (!object.Key || object.Key.endsWith('/')) continue;
      if (!isExcluded(object.Key.slice(listPrefix.length), false)) return { state: 'files' };
    }
    token = nextS3ContinuationToken(page, seenTokens, listPrefix || '/');
  } while (token);
  return { state: 'empty' };
}

/**
 * Docker volume, listed read-only in the same helper image that packs it.
 * Only the excludes the pack really applies count (see volume-excludes.ts).
 */
export async function probeDockerVolume(
  exec: SourceProbeExec,
  volumeName: string,
  excludePatterns: readonly string[],
  maxBytes = MAX_PROBE_BYTES
): Promise<SourceProbe> {
  const result = await exec(
    buildListDockerVolumeFilesCommand(
      volumeName,
      cappedFind('find . \\( -type f -o -type l \\) -print0', maxBytes)
    )
  );
  const isExcluded = createExcludeMatcher(applicableVolumeExcludes(excludePatterns));
  return probeFromNames(result, (rel) => isExcluded(rel, false), maxBytes);
}

async function localExec(command: string, signal?: AbortSignal) {
  const handle = await streamCommandOutput({
    argv: ['sh', '-c', command],
    signal,
    label: 'Source check',
  });
  const chunks: Buffer[] = [];
  for await (const chunk of handle.stdout) chunks.push(chunk);
  const done = await handle.completion;
  signal?.throwIfAborted();
  return {
    code: done.code,
    stdout: Buffer.concat(chunks).toString('utf8'),
    stderr: done.stderr || done.spawnError?.message || '',
  };
}

/** Successful runs known (or, for rows from older versions, seen) to hold files. */
const storedFiles = or(
  eq(backupHistory.sourceHasFiles, true),
  and(
    isNull(backupHistory.sourceHasFiles),
    gt(backupHistory.totalSize, 0),
    or(
      gt(backupHistory.totalSize, LEGACY_EMPTY_ARCHIVE_MAX_BYTES),
      and(
        notLike(backupHistory.artifactPath, '%.gz'),
        notLike(backupHistory.artifactPath, '%.age'),
        notLike(backupHistory.artifactPath, '%.chunks.json')
      )
    )
  )
);

/** True when any successful run of the config stored files (empty successes are skipped). */
export async function configStoredFiles(configId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: backupHistory.id })
    .from(backupHistory)
    .where(
      and(eq(backupHistory.configId, configId), eq(backupHistory.status, 'success'), storedFiles)
    )
    .orderBy(desc(backupHistory.startTime))
    .limit(1);
  return Boolean(row);
}

/** What the parent run of a linked copy stored; null when it was not recorded. */
async function parentRunStoredFiles(historyId: string): Promise<boolean | null> {
  const [row] = await db
    .select({ hasFiles: backupHistory.sourceHasFiles })
    .from(backupHistory)
    .where(eq(backupHistory.id, historyId))
    .limit(1);
  if (typeof row?.hasFiles === 'boolean') return row.hasFiles;
  const [legacy] = await db
    .select({ id: backupHistory.id })
    .from(backupHistory)
    .where(and(eq(backupHistory.id, historyId), storedFiles))
    .limit(1);
  return legacy ? true : null;
}

export type EmptySourceGuardInput = {
  configId: string;
  historyId: string;
  sourceType: string;
  sourceKind: string;
  sourcePath: string;
  allowEmptySource: boolean;
  excludePatterns: readonly string[];
  s3SourceProfile?: S3ProfileConfig | null;
  /** Linked copy: the parent run whose folder is being copied. */
  parentHistoryId?: string | null;
  /** How symlinks are counted; defaults to rsync `--safe-links` tree copies. */
  symlinkPolicy?: SourceSymlinkPolicy;
  /** Runs a command on the source server (`sourceKind=server`). */
  remoteExec: SourceProbeExec;
  signal?: AbortSignal;
};

async function probeSource(input: EmptySourceGuardInput): Promise<SourceProbe> {
  const { sourceKind, sourcePath, excludePatterns, signal } = input;
  const symlinkPolicy = input.symlinkPolicy ?? 'rsync-safe';
  if (input.sourceType === 'docker_volume') {
    const exec =
      sourceKind === 'server'
        ? input.remoteExec
        : (command: string) => localExec(command, signal);
    return probeDockerVolume(exec, sourcePath, excludePatterns);
  }
  if (sourceKind === 'local') {
    return probeLocalSource(
      expandLocalPath(sourcePath),
      excludePatterns,
      signal,
      symlinkPolicy
    );
  }
  if (sourceKind === 's3') {
    if (!input.s3SourceProfile) return { state: 'unknown', reason: 'no S3 profile' };
    return withS3Client(input.s3SourceProfile, (client) =>
      probeS3Source(client, input.s3SourceProfile!.bucket, sourcePath, excludePatterns, signal)
    );
  }
  return probeRemoteSource(
    input.remoteExec,
    sourcePath,
    excludePatterns,
    MAX_PROBE_BYTES,
    symlinkPolicy
  );
}

function skippedSymlinksNote(input: {
  skippedSymlinks?: number;
  skippedSymlinkReason?: SkippedSymlinkReason;
}): string {
  const count = input.skippedSymlinks ?? 0;
  if (count <= 0) return '';
  const many = count !== 1;
  if (input.skippedSymlinkReason === 'not-stored') {
    return ` ${count} symlink${many ? 's' : ''} cannot be stored in this destination and ${many ? 'are' : 'is'} not copied.`;
  }
  return ` ${count} symlink${many ? 's' : ''} ${many ? 'point' : 'points'} outside the source and ${many ? 'are' : 'is'} not copied (rsync --safe-links).`;
}

export function emptySourceMessage(input: {
  sourceType: string;
  sourcePath: string;
  isLinkedCopy: boolean;
  skippedSymlinks?: number;
  skippedSymlinkReason?: SkippedSymlinkReason;
}): string {
  const where =
    input.sourceType === 'docker_volume'
      ? `Docker volume "${input.sourcePath}"`
      : input.sourcePath;
  const cause = input.isLinkedCopy
    ? "Check that the disk or share holding the parent backup's files is mounted."
    : input.sourceType === 'docker_volume'
      ? 'Check that this is the right volume and that its data is there.'
      : 'Check that the disk or share is mounted and that the exclude patterns do not match everything.';
  return (
    `${EMPTY_SOURCE_ERROR_PREFIX}: no files to back up in ${where}, but an earlier run had some.${skippedSymlinksNote(input)} ` +
    `The destination was not changed. ${cause} ` +
    'If the source is meant to be empty, turn on "Allow empty source" (allowEmptySource) for this backup.'
  );
}

/** A database counts as empty only when it has no tables, views, routines, triggers or events. */
export function databaseObjectCountsAreEmpty(counts: DatabaseObjectCounts): boolean {
  return OBJECT_KINDS.every((kind) => counts[kind] === 0);
}

export function databaseEmptySourceMessage(databaseName: string): string {
  return (
    `${EMPTY_SOURCE_ERROR_PREFIX}: database ${databaseName} has no tables, but earlier backups of it had some. ` +
    'The destination was not changed. Check that this is the right database and that it is running and has its data. ' +
    'If the database is meant to be empty, turn on "Allow empty database" (allowEmptySource) for this backup.'
  );
}

/** Whether an earlier run snapshot still describes the same database (name, host, engine, server). */
function sameDatabaseSnapshot(
  snapshot: RestoreConfigSnapshot | null,
  current: RestoreConfigSnapshot
): boolean {
  // Legacy rows without a snapshot can only be matched by their config id.
  if (!snapshot) return true;
  if (snapshot.sourceType !== 'database' || current.sourceType !== 'database') return false;
  if (snapshot.sourceKind !== current.sourceKind || snapshot.serverId !== current.serverId) {
    return false;
  }
  const snapshotName = snapshot.dbName ?? snapshot.sourcePath;
  const currentName = current.dbName ?? current.sourcePath;
  if (
    snapshotName !== currentName ||
    snapshot.dbEngine !== current.dbEngine ||
    (snapshot.dbPort !== undefined &&
      (snapshot.dbPort ?? null) !== (current.dbPort ?? null))
  ) {
    return false;
  }
  if (
    snapshot.dbHost !== undefined &&
    (snapshot.dbHost ?? null) !== (current.dbHost ?? null)
  ) {
    return false;
  }
  if (
    snapshot.dbContainer !== undefined &&
    (snapshot.dbContainer ?? null) !== (current.dbContainer ?? null)
  ) {
    return false;
  }
  return true;
}

/** True when an earlier successful run of the same database had tables. */
export async function configStoredDatabaseTables(
  configId: string,
  currentSnapshot: RestoreConfigSnapshot
): Promise<boolean> {
  const rows = await db
    .select({
      sourceHasFiles: backupHistory.sourceHasFiles,
      logOutput: backupHistory.logOutput,
      configSnapshot: backupHistory.configSnapshot,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.configId, configId),
        eq(backupHistory.status, 'success'),
        or(
          eq(backupHistory.sourceHasFiles, true),
          and(
            isNull(backupHistory.sourceHasFiles),
            like(backupHistory.logOutput, `%${OBJECT_COUNTS_LOG_PREFIX}%`)
          )
        )
      )
    )
    .orderBy(desc(backupHistory.startTime));
  for (const row of rows) {
    if (!sameDatabaseSnapshot(parseRestoreSnapshot(row.configSnapshot), currentSnapshot)) {
      continue;
    }
    if (row.sourceHasFiles === true) return true;
    if (
      row.sourceHasFiles === null &&
      (parseObjectCounts(row.logOutput)?.tables ?? 0) > 0
    ) {
      return true;
    }
  }
  return false;
}

export type EmptyDatabaseGuardInput = {
  configId: string;
  historyId: string;
  /** Database name or SQLite path, as shown in the error. */
  databaseName: string;
  counts: DatabaseObjectCounts;
  allowEmptySource: boolean;
  currentSnapshot: RestoreConfigSnapshot;
};

/**
 * Same guard as {@link guardEmptySource} for database dumps: record whether the
 * database had tables, warn about an empty one, and fail it before landing when
 * an earlier successful run of the same database had tables.
 */
export async function guardEmptyDatabase(input: EmptyDatabaseGuardInput): Promise<string> {
  await db
    .update(backupHistory)
    .set({ sourceHasFiles: input.counts.tables > 0 })
    .where(eq(backupHistory.id, input.historyId))
    .catch((error: unknown) =>
      console.warn(`Could not record source_has_files: ${describeError(error)}`)
    );
  if (!databaseObjectCountsAreEmpty(input.counts)) return '';

  const warning = `WARNING: database ${input.databaseName} has no tables; this backup holds no data.`;
  if (input.allowEmptySource) return `${warning} (empty source is allowed for this backup)`;
  if (await configStoredDatabaseTables(input.configId, input.currentSnapshot)) {
    throw new Error(databaseEmptySourceMessage(input.databaseName));
  }
  return `${warning}. Check that this is the right database and that it is running.`;
}

/**
 * Fail an unexpectedly empty run before its destination is touched. Returns a
 * log line for the run ('' when there is nothing to say).
 */
export async function guardEmptySource(input: EmptySourceGuardInput): Promise<string> {
  if (input.sourceType !== 'path' && input.sourceType !== 'docker_volume') return '';

  let probe: SourceProbe;
  try {
    probe = await probeSource(input);
  } catch (error) {
    input.signal?.throwIfAborted();
    probe = { state: 'unknown', reason: describeError(error) };
  }
  input.signal?.throwIfAborted();
  if (probe.state === 'unknown') {
    return `WARNING: could not check whether the source has files: ${probe.reason}`;
  }

  const hasFiles = probe.state === 'files';
  await db
    .update(backupHistory)
    .set({ sourceHasFiles: hasFiles })
    .where(eq(backupHistory.id, input.historyId))
    .catch((error: unknown) =>
      console.warn(`Could not record source_has_files: ${describeError(error)}`)
    );
  if (probe.state === 'files') return '';

  const warning = `WARNING: the source has no files to back up: ${input.sourcePath}${skippedSymlinksNote(probe)}`;
  if (input.allowEmptySource) return `${warning} (empty source is allowed for this backup)`;

  const parentHadFiles = input.parentHistoryId
    ? await parentRunStoredFiles(input.parentHistoryId)
    : null;
  // A parent run known to be empty was accepted there; its copy follows it.
  const unexpected = parentHadFiles ?? (await configStoredFiles(input.configId));
  if (unexpected) {
    throw new Error(
      emptySourceMessage({
        ...input,
        isLinkedCopy: Boolean(input.parentHistoryId),
        skippedSymlinks: probe.skippedSymlinks,
        skippedSymlinkReason: probe.skippedSymlinkReason,
      })
    );
  }
  return `${warning}. Check that the disk or share is mounted.`;
}

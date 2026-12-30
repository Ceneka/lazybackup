/**
 * Source adapters for incremental deduplicated path backups.
 *
 * A path source is listed (metadata only) and only changed regular files are
 * fetched, in archive order. Local sources use Node fs directly (no temp
 * files); remote sources need GNU find + GNU tar (one `find -printf` listing
 * command and one streamed `tar -cf - -T -` fetch command). Exclude patterns
 * use the rsync-compatible matcher and prune excluded directories. Sockets,
 * fifos and devices are skipped and counted.
 */
import fs from 'fs/promises';
import type { BigIntStats } from 'fs';
import path from 'path';
import {
  byteStringToUtf8,
  createExcludeMatcher,
  parseExcludeRules,
  type ExcludeMatcher,
  type ExcludeRule,
} from '@/lib/backup/exclude-patterns';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  streamRemoteCommandOutput,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import { tarMembers, type ParsedTarHeader } from '@/lib/dedup/tar-reader';
import { compareUtf8 } from '@/lib/dedup/utf8-order';
import type { TarEntry } from '@/lib/dedup/tar-writer';

export type PathSourceEntry = Omit<TarEntry, 'mtime'> & {
  mtime: string;
  ctime: string;
  ino: string;
  nlink: number;
  linkTarget: string;
  /** Local adapter only: device number (inode numbers repeat across mounts). */
  dev?: string;
};

export type PathSourceListing = {
  /** Root entry (relPath ''): a directory for folder sources, or the file itself. */
  root: PathSourceEntry;
  entries: PathSourceEntry[];
  skippedSpecial: number;
  /** Entries that vanished between readdir and lstat during listing. */
  vanishedDuringListing?: number;
};

export type PathSourceFetchSummary = {
  /** Requested paths that vanished before they could be opened/read. */
  vanishedPaths: string[];
  /** Requested paths whose content changed while being read. */
  changedPaths: string[];
};

export type PathSourceFetchedFile =
  | {
      kind: 'file';
      relPath: string;
      /** Header metadata from the source (actual size/type; ctime/ino may be empty). */
      entry: PathSourceEntry;
      data: AsyncIterable<Buffer>;
    }
  | { kind: 'missing'; relPath: string; reason: string };

export type PathSourceFetchOptions = {
  signal?: AbortSignal;
  /** Optional receive cap for remote tar streams. */
  bandwidthLimitKbps?: number | null;
  /** Soft warnings (vanished/changed files, GNU tar exit 1) are reported here. */
  onWarning?: (message: string) => void;
  /** Completion summary (vanished/changed paths), called after the stream ends. */
  onCompletion?: (summary: PathSourceFetchSummary) => void;
};

export type PathSourceAdapter = {
  readonly kind: 'local' | 'server' | 's3';
  list(options?: {
    excludePatterns?: readonly string[];
    signal?: AbortSignal;
  }): Promise<PathSourceListing>;
  fetch(
    relPaths: readonly string[],
    options?: PathSourceFetchOptions
  ): AsyncIterable<PathSourceFetchedFile>;
};

/**
 * Listing cannot be used for incremental transfer (non-UTF-8 name, too many
 * entries, source root is not a directory); the caller falls back to the
 * classic full transfer.
 */
export class IncrementalSourceFallbackError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'IncrementalSourceFallbackError';
    this.reason = reason;
  }
}

export function isIncrementalSourceFallbackError(
  error: unknown
): error is IncrementalSourceFallbackError {
  return error instanceof IncrementalSourceFallbackError;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** UTF-8 byte order of relPath (no per-entry Buffer). */
function sortEntriesByRelPath(entries: PathSourceEntry[]): PathSourceEntry[] {
  return entries.sort((a, b) => compareUtf8(a.relPath, b.relPath));
}

function normalizeRelPathFromFind(raw: string): string {
  let rel = raw.replace(/^\.\/+/, '');
  rel = rel.replace(/\/+$/, '');
  if (rel === '.') rel = '';
  return rel;
}

function formatNsTime(ns: bigint): string {
  if (ns >= 0n) {
    const seconds = ns / 1_000_000_000n;
    const fraction = ns % 1_000_000_000n;
    return `${seconds}.${fraction.toString().padStart(9, '0')}`;
  }
  const seconds = Number(ns) / 1e9;
  return seconds.toFixed(9);
}

export function formatStatTimeNs(ns: bigint): string {
  return formatNsTime(ns);
}

function validateRelPathForFetch(relPath: string): void {
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`Invalid source relative path: ${JSON.stringify(relPath)}`);
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Invalid source relative path: ${JSON.stringify(relPath)}`);
  }
}

function isValidUtf8NameBytes(bytes: Uint8Array): boolean {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
}

export function escapeNonUtf8NameBytes(bytes: Uint8Array): string {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let out = '';
  for (const byte of buf) {
    if (byte >= 0x20 && byte < 0x7f && byte !== 0x5c) {
      out += String.fromCharCode(byte);
    } else if (byte === 0x5c) {
      out += '\\\\';
    } else {
      out += `\\x${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return out;
}

function nonUtf8NameError(bytes: Uint8Array): IncrementalSourceFallbackError {
  return new IncrementalSourceFallbackError(
    `non-UTF-8 file name (${escapeNonUtf8NameBytes(bytes)})`
  );
}

function tooManyEntriesError(): IncrementalSourceFallbackError {
  return new IncrementalSourceFallbackError(
    'source has too many entries for incremental listing'
  );
}

const MAX_WARNING_NAMES = 20;

export function emitFetchWarnings(
  summary: Pick<PathSourceFetchSummary, 'vanishedPaths' | 'changedPaths'>,
  onWarning?: (message: string) => void
): void {
  if (!onWarning) return;
  const vanished = [...new Set(summary.vanishedPaths)];
  for (const relPath of vanished.slice(0, MAX_WARNING_NAMES)) {
    onWarning(`warning: ${relPath} vanished before it could be read; skipped`);
  }
  if (vanished.length > MAX_WARNING_NAMES) {
    onWarning(
      `warning: and ${vanished.length - MAX_WARNING_NAMES} more files vanished before they could be read; skipped`
    );
  }
  const changed = [...new Set(summary.changedPaths)];
  for (const relPath of changed.slice(0, MAX_WARNING_NAMES)) {
    onWarning(
      `warning: ${relPath} changed while being read; it will be fetched again next run`
    );
  }
  if (changed.length > MAX_WARNING_NAMES) {
    onWarning(
      `warning: and ${changed.length - MAX_WARNING_NAMES} more files changed while being read; they will be fetched again next run`
    );
  }
}

// ---------------------------------------------------------------------------
// Local source adapter
// ---------------------------------------------------------------------------

export type LocalPathSourceOptions = {
  /** Absolute (or relative) source folder path. */
  rootPath: string;
  /** Injectable lstat seam (tests for listing races). */
  lstatImpl?: (target: string) => Promise<BigIntStats>;
  /**
   * Strict fetch (internal sources that must be copied exactly, e.g. the Git
   * mirror): a file that vanishes before it is opened, or whose size or
   * mtime/ctime changes while it is read, throws instead of being omitted or
   * padded/truncated with a warning. Path backups keep the lenient policy.
   */
  strict?: boolean;
};

/** The entry is gone, or one of its parent folders was replaced by a file. */
function isVanishedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Thrown by strict local fetches when a file vanished or changed mid-read. */
export class StrictSourceChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StrictSourceChangedError';
  }
}

async function lstatBig(target: string): Promise<BigIntStats> {
  return fs.lstat(target, { bigint: true });
}

function localEntryFromStat(
  stat: BigIntStats,
  relPath: string,
  type: PathSourceEntry['type'],
  linkTarget: string
): PathSourceEntry {
  const size = stat.isFile() ? Number(stat.size) : 0;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`File is too large for tar header: ${relPath}`);
  }
  return {
    relPath,
    type,
    size,
    mtime: formatNsTime(stat.mtimeNs),
    ctime: formatNsTime(stat.ctimeNs),
    ino: stat.ino.toString(),
    dev: stat.dev.toString(),
    nlink: Number(stat.nlink),
    mode: Number(stat.mode & 0o7777n),
    uid: Number(stat.uid),
    gid: Number(stat.gid),
    uname: '',
    gname: '',
    linkTarget,
  };
}

function localFullPath(rootPath: string, relPath: string): string {
  if (!relPath) return rootPath;
  return path.join(rootPath, ...relPath.split('/'));
}

export function createLocalPathSourceAdapter(
  options: LocalPathSourceOptions
): PathSourceAdapter {
  // A root that is a symlink is followed, like rsync and the shell do: listing
  // the link itself would store an empty archive. Names, catalog identity and
  // error messages keep the configured path.
  const configuredPath = path.resolve(options.rootPath);
  let rootPath = configuredPath;
  let rootResolved = false;
  const resolveRoot = async (): Promise<void> => {
    try {
      rootPath = await fs.realpath(configuredPath);
      rootResolved = true;
    } catch (error) {
      throw new Error(`Cannot read source path ${configuredPath}: ${describeError(error)}`);
    }
  };
  const lstat = options.lstatImpl ?? lstatBig;
  const strict = options.strict === true;

  return {
    kind: 'local',
    async list(listOptions = {}): Promise<PathSourceListing> {
      const signal = listOptions.signal;
      signal?.throwIfAborted();
      const matcher: ExcludeMatcher = createExcludeMatcher(
        listOptions.excludePatterns ?? []
      );
      await resolveRoot();
      let rootStat: BigIntStats;
      try {
        rootStat = await lstat(rootPath);
      } catch (error) {
        throw new Error(`Cannot read source path ${configuredPath}: ${describeError(error)}`);
      }
      if (rootStat.isFile()) {
        return {
          root: localEntryFromStat(rootStat, '', 'f', ''),
          entries: [],
          skippedSpecial: 0,
          vanishedDuringListing: 0,
        };
      }
      if (!rootStat.isDirectory()) {
        throw new Error(`Unsupported source path type: ${rootPath}`);
      }
      const root = localEntryFromStat(rootStat, '', 'd', '');
      const entries: PathSourceEntry[] = [];
      let skippedSpecial = 0;
      let vanishedDuringListing = 0;

      const vanishedWhileListing = (relPath: string): void => {
        if (strict) {
          throw new StrictSourceChangedError(`Source entry vanished while listing: ${relPath}`);
        }
        vanishedDuringListing += 1;
      };

      /** False when a folder below the root vanished before it could be read. */
      const walk = async (relDir: string): Promise<boolean> => {
        signal?.throwIfAborted();
        const dirPath = localFullPath(rootPath, relDir);
        let rawNames: Buffer[];
        try {
          rawNames = (await fs.readdir(dirPath, { encoding: 'buffer' })) as Buffer[];
        } catch (error) {
          if (relDir && isVanishedError(error)) {
            vanishedWhileListing(relDir);
            return false;
          }
          throw new Error(
            `Cannot list source directory ${dirPath}: ${describeError(error)}`
          );
        }
        for (const rawName of rawNames) {
          signal?.throwIfAborted();
          if (!isValidUtf8NameBytes(rawName)) {
            const example = relDir
              ? Buffer.concat([Buffer.from(`${relDir}/`, 'utf8'), rawName])
              : rawName;
            throw nonUtf8NameError(example);
          }
          const name = rawName.toString('utf8');
          const relPath = relDir ? `${relDir}/${name}` : name;
          const fullPath = localFullPath(rootPath, relPath);
          let stat: BigIntStats;
          try {
            stat = await lstat(fullPath);
          } catch (error) {
            if (isVanishedError(error)) {
              vanishedWhileListing(relPath);
              continue;
            }
            throw new Error(`Cannot stat source entry ${relPath}: ${describeError(error)}`);
          }
          if (matcher(relPath, stat.isDirectory())) continue;
          if (stat.isDirectory()) {
            const position = entries.push(localEntryFromStat(stat, relPath, 'd', '')) - 1;
            if (!(await walk(relPath))) entries.splice(position, 1);
          } else if (stat.isFile()) {
            entries.push(localEntryFromStat(stat, relPath, 'f', ''));
          } else if (stat.isSymbolicLink()) {
            let target: Buffer;
            try {
              target = await fs.readlink(fullPath, { encoding: 'buffer' });
            } catch (error) {
              if (isVanishedError(error)) {
                vanishedWhileListing(relPath);
                continue;
              }
              throw new Error(
                `Cannot read symlink ${relPath}: ${describeError(error)}`
              );
            }
            const link = localEntryFromStat(stat, relPath, 'l', target.toString('utf8'));
            // A target is only bytes: keep them exactly when they are not UTF-8.
            if (!isValidUtf8NameBytes(target)) link.linkTargetBytes = target;
            entries.push(link);
          } else {
            skippedSpecial += 1;
          }
        }
        return true;
      };
      await walk('');
      return {
        root,
        entries: sortEntriesByRelPath(entries),
        skippedSpecial,
        vanishedDuringListing,
      };
    },
    async *fetch(relPaths, fetchOptions = {}): AsyncIterable<PathSourceFetchedFile> {
      const signal = fetchOptions.signal;
      signal?.throwIfAborted();
      // Read the same folder that was listed, even if the link moved since.
      if (!rootResolved) await resolveRoot();
      const vanished: string[] = [];
      const changed: string[] = [];
      const openHandles = new Set<Awaited<ReturnType<typeof fs.open>>>();
      let completedLoop = false;

      try {
        for (const relPath of relPaths) {
          signal?.throwIfAborted();
          if (relPath !== '') validateRelPathForFetch(relPath);
          const fullPath = localFullPath(rootPath, relPath);
          let handle: Awaited<ReturnType<typeof fs.open>>;
          try {
            handle = await fs.open(fullPath, 'r');
          } catch (error) {
            if (isVanishedError(error)) {
              if (strict) {
                throw new StrictSourceChangedError(
                  `Source file vanished before it could be read: ${relPath}`
                );
              }
              vanished.push(relPath);
              continue;
            }
            throw new Error(`Cannot open source file ${relPath}: ${describeError(error)}`);
          }
          let stat: BigIntStats;
          try {
            stat = await handle.stat({ bigint: true });
          } catch (error) {
            await handle.close().catch(() => {});
            throw new Error(`Cannot stat open source file ${relPath}: ${describeError(error)}`);
          }
          if (!stat.isFile()) {
            await handle.close().catch(() => {});
            throw new Error(`Source file is no longer a regular file: ${relPath}`);
          }
          const entry = localEntryFromStat(stat, relPath, 'f', '');
          openHandles.add(handle);
          let closed = false;
          const closeHandle = async (): Promise<void> => {
            if (closed) return;
            closed = true;
            openHandles.delete(handle);
            await handle.close().catch(() => {});
          };
          const data: AsyncIterable<Buffer> = (async function* () {
            try {
              let remaining = entry.size;
              let position = 0;
              let shrank = false;
              let grew = false;
              const buffer = Buffer.allocUnsafe(256 * 1024);
              while (remaining > 0) {
                signal?.throwIfAborted();
                const want = Math.min(buffer.length, remaining);
                const { bytesRead } = await handle.read(buffer, 0, want, position);
                if (bytesRead === 0) break;
                position += bytesRead;
                remaining -= bytesRead;
                yield Buffer.from(buffer.subarray(0, bytesRead));
              }
              if (strict && remaining > 0) {
                throw new StrictSourceChangedError(
                  `Source file changed while being read: ${relPath} (shrank from ${entry.size} bytes)`
                );
              }
              if (remaining > 0) {
                shrank = true;
                let left = remaining;
                const zeros = Buffer.alloc(Math.min(64 * 1024, left));
                while (left > 0) {
                  const take = Math.min(left, zeros.length);
                  yield take === zeros.length ? zeros : zeros.subarray(0, take);
                  left -= take;
                }
              } else {
                const probe = Buffer.alloc(1);
                const { bytesRead } = await handle.read(probe, 0, 1, position);
                if (bytesRead > 0) grew = true;
              }
              if (strict) {
                if (grew) {
                  throw new StrictSourceChangedError(
                    `Source file changed while being read: ${relPath} (grew beyond ${entry.size} bytes)`
                  );
                }
                // Same size but rewritten in place: compare the open fd's
                // metadata before and after the read.
                const after = await handle.stat({ bigint: true });
                if (
                  after.size !== stat.size ||
                  after.mtimeNs !== stat.mtimeNs ||
                  after.ctimeNs !== stat.ctimeNs
                ) {
                  throw new StrictSourceChangedError(
                    `Source file changed while being read: ${relPath} (metadata changed)`
                  );
                }
              }
              if (shrank || grew) changed.push(relPath);
            } finally {
              await closeHandle();
            }
          })();
          yield { kind: 'file', relPath, entry, data };
        }
        completedLoop = true;
      } finally {
        // On early return/abort close every handle; on normal completion the
        // per-file data generators own their handles until consumed.
        if (!completedLoop) {
          for (const handle of [...openHandles]) {
            openHandles.delete(handle);
            await handle.close().catch(() => {});
          }
        }
      }
      signal?.throwIfAborted();
      emitFetchWarnings(
        { vanishedPaths: vanished, changedPaths: changed },
        fetchOptions.onWarning
      );
      fetchOptions.onCompletion?.({
        vanishedPaths: [...vanished],
        changedPaths: [...changed],
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Server (SSH) source adapter
// ---------------------------------------------------------------------------

export type ServerCommandResult = {
  code: number | null;
  signal?: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
  spawnError?: Error | null;
};

export type ServerCommandRunner = (options: {
  command: string;
  stdin?: Buffer | string;
  signal?: AbortSignal;
  bandwidthLimitKbps?: number | null;
}) => Promise<ServerCommandResult>;

export type ServerPathSourceOptions = {
  remotePath: string;
  /** SSH key-auth target used for streamed commands (required unless runCommand is injected). */
  target?: SshCommandTarget;
  spawnImpl?: StreamSpawn;
  /** Injectable test seam replacing SSH for all commands. */
  runCommand?: ServerCommandRunner;
  /** Override the listing output cap (tests). */
  maxListingBytes?: number;
};

const REMOTE_VERSION_SPLIT = '__LAZYBACKUP_VERSION_SPLIT__';
const REMOTE_DIR_MARKER = '__LAZYBACKUP_SOURCE_IS_DIR__';
const REMOTE_FIND_MARKER = '__LAZYBACKUP_FIND_VERSION__';
export const MAX_REMOTE_LISTING_BYTES = 128 * 1024 * 1024;
const MAX_TAR_STDERR_BYTES = 1024 * 1024;

export type RemoteExecSeam = (
  command: string,
  options?: { signal?: AbortSignal }
) => Promise<{ code: number | null; stdout: string | Buffer; stderr: string }>;

export type GnuToolProbe =
  | { ok: true }
  | { ok: false; reason: string; kind: 'tools' | 'source' | 'connection' };

/**
 * Detect GNU find + GNU tar on a source server and check that the quoted
 * remote source path is a directory (one tiny command round-trip).
 */
export async function probeGnuRemoteTools(
  exec: RemoteExecSeam,
  remotePathOrSignal?: string | AbortSignal,
  maybeSignal?: AbortSignal
): Promise<GnuToolProbe> {
  const remotePath =
    typeof remotePathOrSignal === 'string' ? remotePathOrSignal : undefined;
  const signal =
    typeof remotePathOrSignal === 'string' ? maybeSignal : remotePathOrSignal;
  signal?.throwIfAborted();
  const dirProbe = remotePath
    ? `if test -d ${remotePathShellWord(remotePath)}; then printf '\\n${REMOTE_DIR_MARKER}\\n'; fi; `
    : '';
  // Output order: [dir marker] FIND marker, find --version, SPLIT, tar --version.
  const command = `${dirProbe}printf '\\n${REMOTE_FIND_MARKER}\\n'; find --version 2>&1; printf '\\n${REMOTE_VERSION_SPLIT}\\n'; tar --version 2>&1`;
  let result: { code: number | null; stdout: string | Buffer; stderr: string };
  try {
    result = await exec(command, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    return { ok: false, reason: describeError(error), kind: 'connection' };
  }
  signal?.throwIfAborted();
  const text =
    typeof result.stdout === 'string'
      ? result.stdout
      : Buffer.from(result.stdout).toString('utf8');
  const splitAt = text.indexOf(REMOTE_VERSION_SPLIT);
  const findMarkerAt = text.indexOf(REMOTE_FIND_MARKER);
  const findStart = findMarkerAt >= 0 ? findMarkerAt + REMOTE_FIND_MARKER.length : 0;
  const findPart =
    splitAt >= 0 && splitAt >= findStart ? text.slice(findStart, splitAt) : text.slice(findStart);
  const tarPart = splitAt >= 0 ? text.slice(splitAt + REMOTE_VERSION_SPLIT.length) : '';
  if (remotePath && !text.includes(REMOTE_DIR_MARKER)) {
    return {
      ok: false,
      reason: 'source path is not a directory',
      kind: 'source',
    };
  }
  const findText = findPart.replace(REMOTE_DIR_MARKER, '');
  if (!/GNU/i.test(findText)) {
    return {
      ok: false,
      reason: 'GNU findutils was not found (find --version)',
      kind: 'tools',
    };
  }
  if (!/GNU/i.test(tarPart)) {
    return {
      ok: false,
      reason: 'GNU tar was not found (tar --version)',
      kind: 'tools',
    };
  }
  return { ok: true };
}

const FIND_FORMAT =
  '%y\\0%P\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%U\\0%G\\0%u\\0%g\\0%l\\0%n\\0';
const FIND_FIELDS = 13;

function shellWordForFindTest(value: string): string {
  return shellSingleQuote(value);
}

/**
 * `find` test for the directories a rule matches, or null when there is no
 * exact equivalent: slash-free basename patterns (`-name`, `*`/`?` globs
 * included) and anchored paths with globs in the last name only.
 */
function findTestForRule(rule: ExcludeRule): string | null {
  let pattern = rule.pattern;
  // Only directories are pruned, and `dir/***` matches the directory too.
  if (pattern.endsWith('/***')) pattern = pattern.slice(0, -4);
  if (!rule.anchored) pattern = pattern.replace(/^(?:\*\*\/)+/, '');
  if (!pattern || pattern.includes('**') || /[\\[\]\r\n]/.test(pattern)) return null;
  const text = byteStringToUtf8(pattern);
  if (!rule.anchored) {
    // -name uses fnmatch on the basename, same as slash-free rsync patterns.
    return pattern.includes('/') ? null : `-name ${shellWordForFindTest(text)}`;
  }
  const test = `-path ${shellWordForFindTest(`./${text}`)}`;
  if (!/[*?]/.test(pattern)) return test;
  const parent = text.slice(0, text.lastIndexOf('/') + 1);
  if (/[*?]/.test(parent)) return null;
  // find's globs cross `/` and rsync's do not: stay at the depth of the pattern.
  return `${test} ! -path ${shellWordForFindTest(`./${parent}*/*`)}`;
}

/**
 * Translate exclude patterns into a GNU find `-prune`, so excluded folders are
 * not even read (they may be large, or closed to the backup user). Patterns
 * without an exact equivalent stay filtered locally. The first matching rule
 * wins, so an exclude never prunes what an earlier `+ pattern` keeps; after a
 * `+` that cannot be translated nothing else is pruned.
 */
export function buildFindPruneExpression(excludePatterns: readonly string[]): string {
  const kept: string[] = [];
  const groups: Array<{ kept: number; tests: Set<string> }> = [];
  for (const rule of parseExcludeRules(excludePatterns)) {
    const test = findTestForRule(rule);
    if (rule.include) {
      if (!test) break;
      kept.push(test);
      continue;
    }
    if (!test) continue;
    let group = groups.at(-1);
    if (!group || group.kept !== kept.length) {
      group = { kept: kept.length, tests: new Set() };
      groups.push(group);
    }
    group.tests.add(test);
  }
  if (groups.length === 0) return '';
  const joined = groups
    .map((group) => {
      const tests = [...group.tests].join(' -o ');
      if (group.kept === 0) return tests;
      return `\\( ${tests} \\) ! \\( ${kept.slice(0, group.kept).join(' -o ')} \\)`;
    })
    .join(' -o ');
  return ` \\( -type d ! -path . \\( ${joined} \\) -prune \\) -o`;
}

function createRemoteFindParser(matcher: ExcludeMatcher): {
  feed: (chunk: Buffer) => void;
  finish: () => PathSourceListing;
} {
  let root: PathSourceEntry | null = null;
  const entries: PathSourceEntry[] = [];
  let skippedSpecial = 0;
  let vanishedLinks = 0;
  let records = 0;
  let totalFields = 0;
  const recordFields: Buffer[] = [];
  let fieldParts: Buffer[] = [];

  const parseRecord = (raw: Buffer[]): void => {
    records += 1;
    const typeChar = raw[0]!.toString('utf8');
    const relBytes = raw[1]!;
    if (!isValidUtf8NameBytes(relBytes)) throw nonUtf8NameError(relBytes);
    const relRaw = relBytes.toString('utf8');
    const linkBytes = raw[11]!;
    if (typeChar === 'l' && !isValidUtf8NameBytes(linkBytes)) {
      throw nonUtf8NameError(linkBytes);
    }
    const sizeText = raw[2]!.toString('utf8');
    const mtime = raw[3]!.toString('utf8');
    const ctime = raw[4]!.toString('utf8');
    const ino = raw[5]!.toString('utf8');
    const modeText = raw[6]!.toString('utf8');
    const uidText = raw[7]!.toString('utf8');
    const gidText = raw[8]!.toString('utf8');
    const uname = raw[9]!.toString('utf8');
    const gname = raw[10]!.toString('utf8');
    const linkTarget = linkBytes.toString('utf8');
    const nlinkText = raw[12]!.toString('utf8');
    const relPath = normalizeRelPathFromFind(relRaw);
    const isRoot = relPath === '';
    if (isRoot) {
      if (typeChar !== 'd') {
        throw new IncrementalSourceFallbackError('source path is not a directory');
      }
      const size = Number.parseInt(sizeText, 10);
      const mode = Number.parseInt(modeText, 8);
      const uid = Number.parseInt(uidText, 10);
      const gid = Number.parseInt(gidText, 10);
      const nlink = Number.parseInt(nlinkText, 10);
      if (![size, mode, uid, gid, nlink].every((n) => Number.isFinite(n))) {
        throw new Error('Unexpected remote find numeric fields');
      }
      root = {
        relPath: '',
        type: 'd',
        size: 0,
        mtime,
        ctime,
        ino,
        nlink,
        mode,
        uid,
        gid,
        uname,
        gname,
        linkTarget: '',
      };
      return;
    }
    if (typeChar !== 'f' && typeChar !== 'd' && typeChar !== 'l') {
      if (!matcher(relPath, false)) skippedSpecial += 1;
      return;
    }
    const type: PathSourceEntry['type'] = typeChar;
    if (matcher(relPath, type === 'd')) return;
    if (type === 'l' && linkBytes.length === 0) {
      // Links always have a target: this one vanished before find read it.
      vanishedLinks += 1;
      return;
    }
    const size = Number.parseInt(sizeText, 10);
    const mode = Number.parseInt(modeText, 8);
    const uid = Number.parseInt(uidText, 10);
    const gid = Number.parseInt(gidText, 10);
    const nlink = Number.parseInt(nlinkText, 10);
    if (![size, mode, uid, gid, nlink].every((n) => Number.isFinite(n))) {
      throw new Error(`Unexpected remote find numeric fields for ${relPath}`);
    }
    entries.push({
      relPath,
      type,
      size: type === 'f' ? size : 0,
      mtime,
      ctime,
      ino,
      nlink,
      mode,
      uid,
      gid,
      uname,
      gname,
      linkTarget: type === 'l' ? linkTarget : '',
    });
  };

  const pushField = (field: Buffer): void => {
    totalFields += 1;
    recordFields.push(field);
    if (recordFields.length === FIND_FIELDS) {
      const record = recordFields.splice(0, FIND_FIELDS);
      parseRecord(record);
    }
  };

  return {
    feed(chunk: Buffer): void {
      let pos = 0;
      while (pos < chunk.length) {
        const nul = chunk.indexOf(0, pos);
        if (nul < 0) {
          fieldParts.push(chunk.subarray(pos));
          break;
        }
        const part = chunk.subarray(pos, nul);
        let field: Buffer;
        if (fieldParts.length === 0) {
          field = part;
        } else {
          fieldParts.push(part);
          field = Buffer.concat(fieldParts);
          fieldParts = [];
        }
        pushField(field);
        pos = nul + 1;
      }
    },
    finish(): PathSourceListing {
      if (fieldParts.length > 0) {
        const field = Buffer.concat(fieldParts);
        fieldParts = [];
        pushField(field);
      }
      if (records === 0 || totalFields % FIND_FIELDS !== 0) {
        throw new Error(
          `Unexpected remote find listing (${totalFields} NUL-separated fields)`
        );
      }
      if (!root) throw new Error('Remote find listing did not include the source root');
      return {
        root,
        entries: sortEntriesByRelPath(entries),
        skippedSpecial,
        vanishedDuringListing: vanishedLinks,
      };
    },
  };
}

/**
 * Number of folders/files that vanished while find walked the source, or null
 * when anything else went wrong (including the source folder itself).
 */
export function countFindVanished(stderr: string): number | null {
  let vanished = 0;
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^find: (.+): No such file or directory$/.exec(line);
    if (!match || !/^['"`\u2018]?\.\/./.test(match[1]!)) return null;
    vanished += 1;
  }
  return vanished;
}

function normalizeTarMemberName(raw: string): string {
  return raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

const TAR_ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13,
};

/**
 * Undo GNU tar's quoting of a name in a diagnostic: C-style escapes, `\\ooo`
 * octal bytes (everything outside ASCII under LC_ALL=C) and `\\:`.
 */
export function decodeTarDiagnosticName(quoted: string): string {
  if (!quoted.includes('\\')) return quoted;
  const parts: Buffer[] = [];
  for (let i = 0; i < quoted.length; i += 1) {
    if (quoted[i] !== '\\' || i + 1 >= quoted.length) {
      const next = quoted.indexOf('\\', i + 1);
      const end = next < 0 ? quoted.length : next;
      parts.push(Buffer.from(quoted.slice(i, end), 'utf8'));
      i = end - 1;
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(quoted.slice(i + 1, i + 4));
    if (octal) {
      parts.push(Buffer.from([parseInt(octal[0], 8)]));
      i += 3;
      continue;
    }
    i += 1;
    const code = TAR_ESCAPES[quoted[i]!];
    parts.push(code === undefined ? Buffer.from(quoted[i]!, 'utf8') : Buffer.from([code]));
  }
  return Buffer.concat(parts).toString('utf8');
}

const TAR_VANISHED_RE = /^(.*): Cannot (?:stat|open): No such file or directory$/;
const TAR_CHANGED_RE =
  /^(.*): (?:file changed as we read it|File shrank by \d+ bytes; padding with zeros)$/;

type TarStderrAnalysis = {
  vanished: Set<string>;
  changed: Set<string>;
  errors: string[];
};

function analyzeTarStderr(
  stderr: string,
  requested: readonly string[]
): TarStderrAnalysis {
  const vanished = new Set<string>();
  const changed = new Set<string>();
  const errors: string[] = [];
  const names = new Set(requested);
  const requestedName = (reported: string): string | null => {
    const quoted = reported.replace(/^\.\//, '');
    if (names.has(quoted)) return quoted;
    const decoded = decodeTarDiagnosticName(quoted);
    return names.has(decoded) ? decoded : null;
  };
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^tar: Exiting with failure status due to previous errors\s*$/.test(line)) continue;
    const rest = line.startsWith('tar: ') ? line.slice(5) : '';
    const gone = TAR_VANISHED_RE.exec(rest);
    const touched = gone ? null : TAR_CHANGED_RE.exec(rest);
    const name = requestedName((gone ?? touched)?.[1] ?? '');
    if (name && gone) vanished.add(name);
    else if (name && touched) changed.add(name);
    else errors.push(line);
  }
  return { vanished, changed, errors };
}

export function createServerPathSourceAdapter(
  options: ServerPathSourceOptions
): PathSourceAdapter {
  const remotePath = options.remotePath;
  if (!remotePath) throw new Error('Remote path is required');
  const target = options.target;
  const maxListingBytes = options.maxListingBytes ?? MAX_REMOTE_LISTING_BYTES;

  const openStream = async (
    command: string,
    stdin: Buffer | string | undefined,
    streamOptions: {
      signal?: AbortSignal;
      bandwidthLimitKbps?: number | null;
      label?: string;
      stderrLimit?: number;
    }
  ): Promise<{
    stdout: AsyncIterable<Buffer>;
    completion: Promise<ServerCommandResult>;
    kill: () => void;
  }> => {
    if (options.runCommand) {
      const result = await options.runCommand({
        command,
        stdin,
        signal: streamOptions.signal,
        bandwidthLimitKbps: streamOptions.bandwidthLimitKbps,
      });
      const bytes = Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout ?? '', 'utf8');
      return {
        stdout: (async function* () {
          if (bytes.length > 0) yield bytes;
        })(),
        completion: Promise.resolve(result),
        kill: () => {},
      };
    }
    if (!target) {
      throw new Error('SSH target is required for the server source adapter');
    }
    const handle = await streamRemoteCommandOutput({
      ...target,
      remoteCommand: command,
      stdin,
      signal: streamOptions.signal,
      spawnImpl: options.spawnImpl,
      bandwidthLimitKbps: streamOptions.bandwidthLimitKbps,
      stderrLimit: streamOptions.stderrLimit,
      label: streamOptions.label,
    });
    const completion = handle.completion.then((completion) => ({
      code: completion.code,
      signal: completion.signal,
      stdout: Buffer.alloc(0),
      stderr: completion.stderr,
      spawnError: completion.spawnError,
    }));
    return { stdout: handle.stdout, completion, kill: handle.kill };
  };

  return {
    kind: 'server',
    async list(listOptions = {}): Promise<PathSourceListing> {
      const signal = listOptions.signal;
      signal?.throwIfAborted();
      const excludePatterns = listOptions.excludePatterns ?? [];
      const matcher = createExcludeMatcher(excludePatterns);
      const prune = buildFindPruneExpression(excludePatterns);
      const command = `cd -- ${remotePathShellWord(remotePath)} && LC_ALL=C find . -ignore_readdir_race -mindepth 0${prune} -printf '${FIND_FORMAT}'`;
      const stream = await openStream(command, undefined, {
        signal,
        label: 'SSH source listing',
        stderrLimit: MAX_TAR_STDERR_BYTES,
      });
      const parser = createRemoteFindParser(matcher);
      let totalBytes = 0;
      let parseError: unknown = null;
      let finished = false;
      try {
        for await (const chunk of stream.stdout) {
          signal?.throwIfAborted();
          totalBytes += chunk.length;
          if (totalBytes > maxListingBytes) throw tooManyEntriesError();
          if (parseError) continue;
          try {
            parser.feed(chunk);
          } catch (error) {
            if (error instanceof IncrementalSourceFallbackError) throw error;
            parseError = error;
          }
        }
        const completion = await stream.completion;
        finished = true;
        signal?.throwIfAborted();
        if (completion.spawnError) throw completion.spawnError;
        if (completion.signal) {
          throw new Error(
            `Remote listing failed: terminated by signal ${completion.signal}`
          );
        }
        // find exits 1 when a folder vanished before it was read; the source is
        // live, so that alone is a warning. Every other complaint is an error.
        const vanished = countFindVanished(completion.stderr ?? '');
        if (completion.code !== 0 && !(completion.code === 1 && vanished)) {
          throw new Error(
            `Remote listing failed (exit ${completion.code ?? 'unknown'}): ${
              (completion.stderr ?? '').trim() || 'no stderr'
            }`
          );
        }
        if (parseError) throw parseError;
        const listing = parser.finish();
        listing.vanishedDuringListing =
          (listing.vanishedDuringListing ?? 0) + (completion.code === 0 ? 0 : (vanished ?? 0));
        return listing;
      } finally {
        if (!finished) {
          try {
            stream.kill();
          } catch {
            // Already gone.
          }
        }
      }
    },
    async *fetch(relPaths, fetchOptions = {}): AsyncIterable<PathSourceFetchedFile> {
      const signal = fetchOptions.signal;
      signal?.throwIfAborted();
      const summary: PathSourceFetchSummary = { vanishedPaths: [], changedPaths: [] };
      if (relPaths.length === 0) {
        fetchOptions.onCompletion?.(summary);
        return;
      }
      for (const relPath of relPaths) validateRelPathForFetch(relPath);
      // `./` keeps a name like `-x` from being read as an option, and
      // --no-unquote keeps `a\\tb` as it is. GNU tar before 1.29 (CentOS 7) has
      // no --verbatim-files-from, which would do both.
      const stdin = Buffer.concat(
        relPaths.flatMap((relPath) => [
          Buffer.from(`./${relPath}`, 'utf8'),
          Buffer.from([0]),
        ])
      );
      const command =
        `cd -- ${remotePathShellWord(remotePath)} && LC_ALL=C tar -cf - --format=gnu --no-recursion --hard-dereference --null --no-unquote -T -`;
      const stream = await openStream(command, stdin, {
        signal,
        bandwidthLimitKbps: fetchOptions.bandwidthLimitKbps,
        label: 'SSH source fetch',
        stderrLimit: MAX_TAR_STDERR_BYTES,
      });
      const requested = [...relPaths];
      const indexByPath = new Map(requested.map((relPath, index) => [relPath, index]));
      const emitted = new Set<string>();
      const memberIter = tarMembers(stream.stdout)[Symbol.asyncIterator]();
      let lookahead: IteratorResult<{
        header: ParsedTarHeader;
        data: AsyncIterable<Buffer>;
      }> | null = null;
      const peek = async () => {
        if (lookahead === null) lookahead = await memberIter.next();
        return lookahead;
      };
      let finished = false;
      try {
        for (let i = 0; i < requested.length; i += 1) {
          signal?.throwIfAborted();
          const relPath = requested[i]!;
          let matched: {
            header: ParsedTarHeader;
            data: AsyncIterable<Buffer>;
          } | null = null;
          while (true) {
            const next = await peek();
            if (next.done) break;
            const name = normalizeTarMemberName(next.value.header.name);
            const memberIndex = indexByPath.get(name);
            if (memberIndex === undefined) {
              throw new Error(
                `Remote tar fetch returned unexpected member ${JSON.stringify(name)}`
              );
            }
            if (memberIndex < i) {
              throw new Error(
                `Remote tar fetch returned out-of-order member ${JSON.stringify(name)} (expected ${JSON.stringify(relPath)})`
              );
            }
            if (memberIndex === i) {
              matched = next.value;
              lookahead = null;
              break;
            }
            // memberIndex > i: this requested path is absent from the stream.
            break;
          }
          if (!matched) continue;
          if (matched.header.type !== 'file') {
            throw new Error(
              `Remote tar fetch returned non-regular member ${JSON.stringify(relPath)} (${matched.header.type})`
            );
          }
          const header = matched.header;
          const entry: PathSourceEntry = {
            relPath,
            type: 'f',
            size: header.size,
            mtime: `${header.mtime}.0`,
            ctime: '',
            ino: '',
            nlink: 1,
            mode: header.mode,
            uid: header.uid,
            gid: header.gid,
            uname: header.uname,
            gname: header.gname,
            linkTarget: '',
          };
          emitted.add(relPath);
          yield { kind: 'file', relPath, entry, data: matched.data };
        }
        // Drain the rest of the tar stream (padding/end marker) and fail on any
        // unexpected trailing member.
        while (true) {
          const next = await peek();
          if (next.done) break;
          const name = normalizeTarMemberName(next.value.header.name);
          if (indexByPath.has(name)) {
            throw new Error(
              `Remote tar fetch returned out-of-order member ${JSON.stringify(name)}`
            );
          }
          throw new Error(
            `Remote tar fetch returned unexpected member ${JSON.stringify(name)}`
          );
        }
        const completion = await stream.completion;
        finished = true;
        signal?.throwIfAborted();
        if (completion.spawnError) throw completion.spawnError;
        if (completion.signal) {
          throw new Error(
            `Remote tar fetch failed: terminated by signal ${completion.signal}`
          );
        }
        const stderrText = (completion.stderr ?? '').slice(0, MAX_TAR_STDERR_BYTES);
        const analysis = analyzeTarStderr(stderrText, requested);
        const absent = requested.filter((relPath) => !emitted.has(relPath));
        for (const relPath of absent) {
          if (!analysis.vanished.has(relPath)) {
            analysis.errors.push(
              `tar did not produce requested path ${JSON.stringify(relPath)}`
            );
          }
        }
        for (const relPath of analysis.vanished) {
          if (emitted.has(relPath)) {
            analysis.errors.push(
              `tar reported ${JSON.stringify(relPath)} as vanished but still streamed it`
            );
          }
        }
        for (const relPath of analysis.changed) {
          if (!emitted.has(relPath)) {
            analysis.errors.push(
              `tar reported ${JSON.stringify(relPath)} as changed without streaming it`
            );
          }
        }
        const code = completion.code;
        let accepted = false;
        if (code === 0) {
          accepted = analysis.errors.length === 0;
        } else if (code === 1) {
          accepted =
            analysis.errors.length === 0 && analysis.changed.size > 0;
        } else if (typeof code === 'number' && code >= 2) {
          // GNU tar exits 2 for vanished files; files that also changed during
          // the read (exit-1 class) may be reported in the same run.
          accepted = analysis.errors.length === 0 && analysis.vanished.size > 0;
        }
        if (!accepted) {
          const detail = stderrText.trim() || 'no stderr';
          const extra =
            analysis.errors.length > 0 &&
            !stderrText.includes(analysis.errors[0]!)
              ? `; ${analysis.errors.join('; ')}`
              : '';
          throw new Error(
            `Remote tar fetch failed (exit ${code ?? 'unknown'}): ${detail}${extra}`
          );
        }
        summary.vanishedPaths = absent.filter((relPath) =>
          analysis.vanished.has(relPath)
        );
        summary.changedPaths = [...analysis.changed].filter((relPath) =>
          emitted.has(relPath)
        );
        emitFetchWarnings(summary, fetchOptions.onWarning);
        fetchOptions.onCompletion?.({
          vanishedPaths: [...summary.vanishedPaths],
          changedPaths: [...summary.changedPaths],
        });
      } finally {
        if (!finished) {
          try {
            stream.kill();
          } catch {
            // Already gone.
          }
        }
        try {
          await memberIter.return?.();
        } catch {
          // Parser cleanup errors are not fetch errors.
        }
      }
    },
  };
}

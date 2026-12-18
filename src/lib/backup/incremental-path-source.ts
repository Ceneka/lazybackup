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
  createExcludeMatcher,
  type ExcludeMatcher,
} from '@/lib/backup/exclude-patterns';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import {
  streamRemoteCommandOutput,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import { tarMembers, type ParsedTarHeader } from '@/lib/dedup/tar-reader';
import type { TarEntry } from '@/lib/dedup/tar-writer';

export type PathSourceEntry = Omit<TarEntry, 'mtime'> & {
  mtime: string;
  ctime: string;
  ino: string;
  linkTarget: string;
};

export type PathSourceListing = {
  /** Root entry (relPath ''): a directory for folder sources, or the file itself. */
  root: PathSourceEntry;
  entries: PathSourceEntry[];
  skippedSpecial: number;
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
  /** Soft warnings (e.g. GNU tar exit 1) are reported here. */
  onWarning?: (message: string) => void;
};

export type PathSourceAdapter = {
  readonly kind: 'local' | 'server';
  list(options?: {
    excludePatterns?: readonly string[];
    signal?: AbortSignal;
  }): Promise<PathSourceListing>;
  fetch(
    relPaths: readonly string[],
    options?: PathSourceFetchOptions
  ): AsyncIterable<PathSourceFetchedFile>;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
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

// ---------------------------------------------------------------------------
// Local source adapter
// ---------------------------------------------------------------------------

export type LocalPathSourceOptions = {
  /** Absolute (or relative) source folder path. */
  rootPath: string;
};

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
  const rootPath = path.resolve(options.rootPath);

  return {
    kind: 'local',
    async list(listOptions = {}): Promise<PathSourceListing> {
      const signal = listOptions.signal;
      signal?.throwIfAborted();
      const matcher: ExcludeMatcher = createExcludeMatcher(
        listOptions.excludePatterns ?? []
      );
      let rootStat: BigIntStats;
      try {
        rootStat = await lstatBig(rootPath);
      } catch (error) {
        throw new Error(`Cannot read source path ${rootPath}: ${describeError(error)}`);
      }
      if (rootStat.isSymbolicLink()) {
        const linkTarget = await fs.readlink(rootPath).catch(() => '');
        return {
          root: localEntryFromStat(rootStat, '', 'l', linkTarget),
          entries: [],
          skippedSpecial: 0,
        };
      }
      if (rootStat.isFile()) {
        return {
          root: localEntryFromStat(rootStat, '', 'f', ''),
          entries: [],
          skippedSpecial: 0,
        };
      }
      if (!rootStat.isDirectory()) {
        throw new Error(`Unsupported source path type: ${rootPath}`);
      }
      const root = localEntryFromStat(rootStat, '', 'd', '');
      const entries: PathSourceEntry[] = [];
      let skippedSpecial = 0;

      const walk = async (relDir: string): Promise<void> => {
        signal?.throwIfAborted();
        const dirPath = localFullPath(rootPath, relDir);
        const dirents = await fs.readdir(dirPath, { withFileTypes: true });
        for (const dirent of dirents) {
          signal?.throwIfAborted();
          const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
          const isDirHint = dirent.isDirectory();
          if (matcher(relPath, isDirHint)) continue;
          const fullPath = localFullPath(rootPath, relPath);
          let stat: BigIntStats;
          try {
            stat = await lstatBig(fullPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          if (stat.isDirectory()) {
            entries.push(localEntryFromStat(stat, relPath, 'd', ''));
            await walk(relPath);
          } else if (stat.isFile()) {
            entries.push(localEntryFromStat(stat, relPath, 'f', ''));
          } else if (stat.isSymbolicLink()) {
            const linkTarget = await fs.readlink(fullPath).catch(() => '');
            entries.push(localEntryFromStat(stat, relPath, 'l', linkTarget));
          } else {
            skippedSpecial += 1;
          }
        }
      };
      await walk('');
      entries.sort((a, b) => compareUtf8Bytes(a.relPath, b.relPath));
      return { root, entries, skippedSpecial };
    },
    async *fetch(relPaths, fetchOptions = {}): AsyncIterable<PathSourceFetchedFile> {
      const signal = fetchOptions.signal;
      for (const relPath of relPaths) {
        signal?.throwIfAborted();
        if (relPath !== '') validateRelPathForFetch(relPath);
        const fullPath = localFullPath(rootPath, relPath);
        let stat: BigIntStats;
        try {
          stat = await lstatBig(fullPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            yield { kind: 'missing', relPath, reason: 'missing at fetch time' };
            continue;
          }
          throw error;
        }
        if (!stat.isFile()) {
          yield { kind: 'missing', relPath, reason: 'no longer a regular file' };
          continue;
        }
        const entry = localEntryFromStat(stat, relPath, 'f', '');
        const data: AsyncIterable<Buffer> = (async function* () {
          let handle: Awaited<ReturnType<typeof fs.open>>;
          try {
            handle = await fs.open(fullPath, 'r');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
          try {
            const buffer = Buffer.allocUnsafe(256 * 1024);
            let position = 0;
            for (;;) {
              signal?.throwIfAborted();
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
              if (bytesRead === 0) break;
              position += bytesRead;
              yield Buffer.from(buffer.subarray(0, bytesRead));
            }
          } finally {
            await handle.close().catch(() => {});
          }
        })();
        yield { kind: 'file', relPath, entry, data };
      }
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
};

const REMOTE_VERSION_SPLIT = '__LAZYBACKUP_VERSION_SPLIT__';
const REMOTE_MAX_COMMAND_OUTPUT = 128 * 1024 * 1024;

export type RemoteExecSeam = (
  command: string,
  options?: { signal?: AbortSignal }
) => Promise<{ code: number | null; stdout: string | Buffer; stderr: string }>;

export type GnuToolProbe = { ok: true } | { ok: false; reason: string };

/** Detect GNU find + GNU tar on a source server (one tiny command round-trip). */
export async function probeGnuRemoteTools(
  exec: RemoteExecSeam,
  signal?: AbortSignal
): Promise<GnuToolProbe> {
  signal?.throwIfAborted();
  const command = `find --version 2>&1; printf '\\n${REMOTE_VERSION_SPLIT}\\n'; tar --version 2>&1`;
  let result: { code: number | null; stdout: string | Buffer; stderr: string };
  try {
    result = await exec(command, { signal });
  } catch (error) {
    return { ok: false, reason: describeError(error) };
  }
  const text =
    typeof result.stdout === 'string'
      ? result.stdout
      : Buffer.from(result.stdout).toString('utf8');
  const splitAt = text.indexOf(REMOTE_VERSION_SPLIT);
  const findPart = splitAt >= 0 ? text.slice(0, splitAt) : text;
  const tarPart = splitAt >= 0 ? text.slice(splitAt + REMOTE_VERSION_SPLIT.length) : '';
  if (!/GNU/i.test(findPart)) {
    return { ok: false, reason: 'GNU findutils was not found (find --version)' };
  }
  if (!/GNU/i.test(tarPart)) {
    return { ok: false, reason: 'GNU tar was not found (tar --version)' };
  }
  return { ok: true };
}

function splitNulFields(buffer: Buffer): string[] {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0) {
      fields.push(buffer.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  if (start < buffer.length) {
    fields.push(buffer.subarray(start).toString('utf8'));
  }
  return fields;
}

const FIND_FORMAT = '%y\\0%P\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%U\\0%G\\0%u\\0%g\\0%l\\0';
const FIND_FIELDS = 12;

function parseRemoteFindListing(
  buffer: Buffer,
  matcher: ExcludeMatcher
): PathSourceListing {
  const fields = splitNulFields(buffer);
  if (fields.length === 0 || fields.length % FIND_FIELDS !== 0) {
    throw new Error(
      `Unexpected remote find listing (${fields.length} NUL-separated fields)`
    );
  }
  let root: PathSourceEntry | null = null;
  const entries: PathSourceEntry[] = [];
  let skippedSpecial = 0;
  for (let i = 0; i < fields.length; i += FIND_FIELDS) {
    const typeChar = fields[i]!;
    const relRaw = fields[i + 1]!;
    const sizeText = fields[i + 2]!;
    const mtime = fields[i + 3]!;
    const ctime = fields[i + 4]!;
    const ino = fields[i + 5]!;
    const modeText = fields[i + 6]!;
    const uidText = fields[i + 7]!;
    const gidText = fields[i + 8]!;
    const uname = fields[i + 9]!;
    const gname = fields[i + 10]!;
    const linkTarget = fields[i + 11]!;
    const relPath = normalizeRelPathFromFind(relRaw);
    const isRoot = relPath === '';
    if (isRoot) {
      if (typeChar !== 'd') {
        // A root file is not supported by the `cd` listing command.
        throw new Error('Remote source path is not a directory');
      }
      const size = Number.parseInt(sizeText, 10);
      const mode = Number.parseInt(modeText, 8);
      const uid = Number.parseInt(uidText, 10);
      const gid = Number.parseInt(gidText, 10);
      if (![size, mode, uid, gid].every((n) => Number.isFinite(n))) {
        throw new Error('Unexpected remote find numeric fields');
      }
      root = {
        relPath: '',
        type: 'd',
        size: 0,
        mtime,
        ctime,
        ino,
        mode,
        uid,
        gid,
        uname,
        gname,
        linkTarget: '',
      };
      continue;
    }
    if (typeChar !== 'f' && typeChar !== 'd' && typeChar !== 'l') {
      if (!matcher(relPath, false)) skippedSpecial += 1;
      continue;
    }
    const type: PathSourceEntry['type'] = typeChar;
    if (matcher(relPath, type === 'd')) continue;
    const size = Number.parseInt(sizeText, 10);
    const mode = Number.parseInt(modeText, 8);
    const uid = Number.parseInt(uidText, 10);
    const gid = Number.parseInt(gidText, 10);
    if (![size, mode, uid, gid].every((n) => Number.isFinite(n))) {
      throw new Error(`Unexpected remote find numeric fields for ${relPath}`);
    }
    entries.push({
      relPath,
      type,
      size: type === 'f' ? size : 0,
      mtime,
      ctime,
      ino,
      mode,
      uid,
      gid,
      uname,
      gname,
      linkTarget: type === 'l' ? linkTarget : '',
    });
  }
  if (!root) throw new Error('Remote find listing did not include the source root');
  entries.sort((a, b) => compareUtf8Bytes(a.relPath, b.relPath));
  return { root, entries, skippedSpecial };
}

function normalizeTarMemberName(raw: string): string {
  return raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

export function createServerPathSourceAdapter(
  options: ServerPathSourceOptions
): PathSourceAdapter {
  const remotePath = options.remotePath;
  if (!remotePath) throw new Error('Remote path is required');
  const target = options.target;

  const collectCommand: ServerCommandRunner =
    options.runCommand ??
    (async (runOptions) => {
      if (!target) {
        throw new Error('SSH target is required for the server source adapter');
      }
      const handle = await streamRemoteCommandOutput({
        ...target,
        remoteCommand: runOptions.command,
        stdin: runOptions.stdin,
        signal: runOptions.signal,
        spawnImpl: options.spawnImpl,
        bandwidthLimitKbps: runOptions.bandwidthLimitKbps,
        maxBytes: REMOTE_MAX_COMMAND_OUTPUT,
        label: 'SSH source command',
      });
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of handle.stdout) chunks.push(chunk);
      } catch (error) {
        handle.kill();
        throw error;
      }
      const completion = await handle.completion;
      return {
        code: completion.code,
        signal: completion.signal,
        stdout: Buffer.concat(chunks),
        stderr: completion.stderr,
        spawnError: completion.spawnError,
      };
    });

  const openStream = async (
    command: string,
    stdin: Buffer,
    streamOptions: { signal?: AbortSignal; bandwidthLimitKbps?: number | null }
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
        : Buffer.from(result.stdout, 'utf8');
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
      label: 'SSH source fetch',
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
      const matcher = createExcludeMatcher(listOptions.excludePatterns ?? []);
      const command = `cd -- ${remotePathShellWord(remotePath)} && LC_ALL=C find . -mindepth 0 -printf '${FIND_FORMAT}'`;
      const result = await collectCommand({
        command,
        signal: listOptions.signal,
      });
      if (result.signal && !result.spawnError) {
        throw new Error(`Remote listing failed: terminated by signal ${result.signal}`);
      }
      if (result.spawnError) throw result.spawnError;
      if (result.code !== 0) {
        throw new Error(
          `Remote listing failed (exit ${result.code ?? 'unknown'}): ${
            result.stderr.trim() || 'no stderr'
          }`
        );
      }
      return parseRemoteFindListing(result.stdout, matcher);
    },
    async *fetch(relPaths, fetchOptions = {}): AsyncIterable<PathSourceFetchedFile> {
      if (relPaths.length === 0) return;
      for (const relPath of relPaths) validateRelPathForFetch(relPath);
      const stdin = Buffer.concat(
        relPaths.flatMap((relPath) => [Buffer.from(relPath, 'utf8'), Buffer.from([0])])
      );
      const command =
        `cd -- ${remotePathShellWord(remotePath)} && tar -cf - --format=gnu --no-recursion --hard-dereference --null --verbatim-files-from --ignore-failed-read -T -`;
      const signal = fetchOptions.signal;
      const stream = await openStream(command, stdin, {
        signal,
        bandwidthLimitKbps: fetchOptions.bandwidthLimitKbps,
      });
      const requested = relPaths;
      const requestedSet = new Set(requested);
      const memberIter = tarMembers(stream.stdout)[Symbol.asyncIterator]();
      let lookahead: IteratorResult<{
        header: ParsedTarHeader;
        data: AsyncIterable<Buffer>;
      }> | null = null;
      const peek = async () => {
        if (lookahead === null) lookahead = await memberIter.next();
        return lookahead;
      };
      const drainMember = async (member: { data: AsyncIterable<Buffer> }) => {
        for await (const _chunk of member.data) {
          // discard unexpected/non-file member payload
        }
      };
      let finished = false;
      try {
        for (const relPath of requested) {
          signal?.throwIfAborted();
          let matched: {
            header: ParsedTarHeader;
            data: AsyncIterable<Buffer>;
          } | null = null;
          while (true) {
            const next = await peek();
            if (next.done) break;
            const name = normalizeTarMemberName(next.value.header.name);
            if (name === relPath) {
              matched = next.value;
              lookahead = null;
              break;
            }
            if (!requestedSet.has(name)) {
              await drainMember(next.value);
              lookahead = null;
              continue;
            }
            // The next member belongs to a later requested path: this one was skipped.
            break;
          }
          if (!matched) {
            yield {
              kind: 'missing',
              relPath,
              reason: 'not present in the fetched tar stream',
            };
            continue;
          }
          if (matched.header.type !== 'file') {
            await drainMember(matched);
            yield {
              kind: 'missing',
              relPath,
              reason: `not a regular file (${matched.header.type})`,
            };
            continue;
          }
          const header = matched.header;
          const entry: PathSourceEntry = {
            relPath,
            type: 'f',
            size: header.size,
            mtime: `${header.mtime}.0`,
            ctime: '',
            ino: '',
            mode: header.mode,
            uid: header.uid,
            gid: header.gid,
            uname: header.uname,
            gname: header.gname,
            linkTarget: '',
          };
          yield { kind: 'file', relPath, entry, data: matched.data };
        }
        // Drain the rest of the tar stream (padding/end marker) and finish parsing.
        while (true) {
          const next = await peek();
          if (next.done) break;
          await drainMember(next.value);
          lookahead = null;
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
        if (completion.code === 1) {
          const detail = completion.stderr.trim();
          fetchOptions.onWarning?.(
            detail
              ? `tar exited with status 1: ${detail.slice(0, 500)}`
              : 'tar exited with status 1 (a file changed or vanished while reading)'
          );
        } else if (completion.code !== 0) {
          throw new Error(
            `Remote tar fetch failed (exit ${completion.code ?? 'unknown'}): ${
              completion.stderr.trim() || 'no stderr'
            }`
          );
        }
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

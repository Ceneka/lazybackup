/**
 * Full-tar fallback for deduplicated path backups.
 *
 * When the incremental listing is unavailable (no GNU find/tar on the source,
 * a non-UTF-8 name, the listing entry cap, a root that is not a directory) the
 * source is read with one plain `tar -cf -` (GNU, BusyBox and BSD tar all
 * work), optionally gzip-compressed on the wire, and every entry is re-emitted
 * through the deterministic tar writer as `tar-member-fastcdc-v1` members. No
 * temporary tree or archive is written on this host or on the source (only
 * the one-byte pipeline status file when gzip is used), and member headers are
 * identical to the incremental producer's, so unchanged files reuse the same
 * chunks whichever way a run read them.
 *
 * Every fallback run reads and sends every file (no catalog reuse). Hard links
 * (`tar` typeflag '1') are stored as regular files: their data is not repeated
 * in the stream, so they are read again in a second short `tar` pass after the
 * main stream succeeded.
 */
import path from 'path';
import { Readable, pipeline } from 'stream';
import { createGunzip } from 'zlib';
import fs from 'fs/promises';
import { createExcludeMatcher } from '@/lib/backup/exclude-patterns';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import type { StreamingRemoteOutput } from '@/lib/ssh/stream-command';
import type { MemberItem, MemberProducerContext } from '@/lib/dedup/land';
import { tarMembers, type ParsedTarHeader, type ParsedTarMember } from '@/lib/dedup/tar-reader';
import {
  TAR_END_OF_ARCHIVE_BYTES,
  assertSafeTarRelPathBytes,
  tarMemberBytes,
  type TarEntry,
} from '@/lib/dedup/tar-writer';
import type { DedupLandingMembersFactory } from './dedup-landing';

/** Runs one shell command on the source and streams its stdout. */
export type FullTarCommandRunner = (options: {
  command: string;
  stdin?: Buffer;
  signal: AbortSignal;
  bandwidthLimitKbps?: number | null;
  label: string;
  stderrLimit: number;
}) => Promise<StreamingRemoteOutput>;

export type FullTarSource = {
  kind: 'local' | 'server';
  /** Source path as configured (remote path for servers, absolute local path otherwise). */
  sourcePath: string;
  rootType: 'directory' | 'file';
  /** Compress on the wire (`gzip -c` on the source, gunzip here). */
  gzip: boolean;
  run: FullTarCommandRunner;
};

export type CreateFullTarPathProducerOptions = {
  rootName: string;
  source: FullTarSource;
  excludePatterns: readonly string[];
  bandwidthLimitKbps?: number | null;
};

export type FullTarPathProducer = {
  factory: DedupLandingMembersFactory;
};

const MAX_TAR_STDERR_BYTES = 1024 * 1024;
const MAX_WARNING_LINES = 20;
const STATUS_TEMPLATE = '/tmp/lazybackup-tarstatus-XXXXXX';

function shellWordForPath(kind: FullTarSource['kind'], value: string): string {
  return kind === 'server' ? remotePathShellWord(value) : shellSingleQuote(value);
}

/**
 * Wrap a tar-producing shell snippet (whose `$?` is tar's status) so stdout
 * carries the tar stream, optionally gzip-compressed, and the command exits
 * with tar's own status. With gzip, `tar | gzip` would report gzip's status,
 * so tar's code goes through a one-byte status file (like database dumps).
 */
export function wrapTarCommand(cdWord: string, tarScript: string, gzip: boolean): string {
  if (!gzip) return `cd -- ${cdWord} && { ${tarScript}; }`;
  return [
    `cd -- ${cdWord} || exit 2`,
    `st=$(mktemp ${STATUS_TEMPLATE}) || exit 2`,
    `{ ${tarScript}; echo $? > "$st"; } | gzip -c`,
    'gz=$?',
    'ec=$(cat "$st" 2>/dev/null)',
    'rm -f "$st"',
    `if [ "$gz" -ne 0 ]; then echo "lazybackup: gzip failed (exit $gz)" >&2; exit 125; fi`,
    '[ -n "$ec" ] || ec=2',
    'exit "$ec"',
  ].join('; ');
}

/**
 * GNU tar turns `a\tb` into a tab even in names given as arguments. Sets `$u`
 * to the option that stops it, for tars that have it.
 */
export const TAR_LITERAL_NAMES =
  'u=; if tar --no-unquote --version >/dev/null 2>&1; then u=--no-unquote; fi;';

/** Main pass: `tar -cf -` of the source folder (`.`) or of the single file. */
export function buildFullTarCommand(source: Pick<FullTarSource, 'kind' | 'sourcePath' | 'rootType' | 'gzip'>): string {
  if (source.rootType === 'directory') {
    return wrapTarCommand(
      shellWordForPath(source.kind, source.sourcePath),
      'LC_ALL=C tar -cf - .',
      source.gzip
    );
  }
  const trimmed = source.sourcePath.replace(/\/+$/, '');
  const dir = path.posix.dirname(trimmed);
  const base = path.posix.basename(trimmed);
  return wrapTarCommand(
    shellWordForPath(source.kind, dir || '.'),
    base.includes('\\')
      ? `${TAR_LITERAL_NAMES} LC_ALL=C tar $u -cf - ${shellSingleQuote(`./${base}`)}`
      : `LC_ALL=C tar -cf - ${shellSingleQuote(`./${base}`)}`,
    source.gzip
  );
}

/**
 * Hard-link pass: one `tar -cf - <name>` per stdin line (each a separate
 * archive, so tar cannot turn a repeated name back into a hard link). The
 * status is the last failing tar's.
 */
export function buildHardlinkTarCommand(source: Pick<FullTarSource, 'kind' | 'sourcePath' | 'gzip'>): string {
  return wrapTarCommand(
    shellWordForPath(source.kind, source.sourcePath),
    `rc=0; ${TAR_LITERAL_NAMES} while IFS= read -r f; do LC_ALL=C tar $u -cf - "$f" </dev/null || rc=$?; done; (exit $rc)`,
    source.gzip
  );
}

export type TarStderrPolicy = {
  ok: boolean;
  warnings: string[];
  vanished: number;
  changed: number;
  errors: string[];
};

const IGNORED_LINE_RE = [
  /^tar: Exiting with failure status due to previous errors\s*$/,
  /^tar: Error exit delayed from previous errors\.?\s*$/i,
  /^tar: Removing leading [`'"]?\/['"]? from member names\s*$/,
];
const VANISHED_RE = [
  /No such file or directory\s*$/,
  /File removed before we read it\s*$/i,
];
const CHANGED_RE = [
  /file changed as we read it\s*$/i,
  /File shrank by \d+ bytes; padding with zeros\s*$/,
  /file changed size\s*$/i,
];
const SPECIAL_RE = [
  /socket ignored\s*$/i,
  /cannot archive socket\s*$/i,
  /skipping socket\s*$/i,
];

/**
 * Exit/stderr policy for a source `tar -cf -` (same spirit as the incremental
 * server fetch): exit 0 is success (stderr lines become warnings); exit 1/2 is
 * accepted only when every stderr line is a vanished/changed-while-read/
 * socket-ignored notice (warn, keep); anything else fails with tar's stderr.
 */
export function evaluateSourceTarExit(
  code: number | null,
  signal: NodeJS.Signals | null | undefined,
  stderr: string
): TarStderrPolicy {
  const warnings: string[] = [];
  const errors: string[] = [];
  let vanished = 0;
  let changed = 0;
  let classified = 0;
  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (IGNORED_LINE_RE.some((re) => re.test(line))) continue;
    if (line === '…(stderr truncated)') {
      errors.push(line);
      continue;
    }
    const isTarLine = /^(?:[\w./-]*tar|bsdtar): /.test(line);
    if (isTarLine && VANISHED_RE.some((re) => re.test(line))) {
      vanished += 1;
      classified += 1;
      warnings.push(`warning: ${line} (vanished; skipped)`);
      continue;
    }
    if (isTarLine && CHANGED_RE.some((re) => re.test(line))) {
      changed += 1;
      classified += 1;
      warnings.push(`warning: ${line} (kept as read)`);
      continue;
    }
    if (isTarLine && SPECIAL_RE.some((re) => re.test(line))) {
      classified += 1;
      warnings.push(`warning: ${line}`);
      continue;
    }
    errors.push(line);
  }
  let ok: boolean;
  if (signal) ok = false;
  else if (code === 0) {
    ok = true;
    // Unknown lines with exit 0 are reported, not fatal (tar decided they were notices).
    for (const line of errors) warnings.push(`warning: ${line}`);
    errors.length = 0;
  } else if (code === 1 || code === 2) {
    ok = errors.length === 0 && classified > 0;
  } else ok = false;
  return { ok, warnings, vanished, changed, errors };
}

function sourceTarError(
  label: string,
  code: number | null,
  signal: NodeJS.Signals | null | undefined,
  stderr: string
): Error {
  const detail = stderr.trim() || 'no stderr';
  const status = signal ? `terminated by signal ${signal}` : `exit ${code ?? 'unknown'}`;
  return new Error(`${label} failed (${status}): ${detail}`);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** `./a/b/` → `a/b`; `.`/`./` → '' (the root). Throws on unsafe names. */
export function normalizeSourceMemberName(raw: Buffer): Buffer {
  let start = 0;
  let end = raw.length;
  for (;;) {
    if (end - start >= 2 && raw[start] === 0x2e && raw[start + 1] === 0x2f) {
      start += 2;
      while (start < end && raw[start] === 0x2f) start += 1;
      continue;
    }
    break;
  }
  while (end > start && raw[end - 1] === 0x2f) end -= 1;
  if (end - start === 1 && raw[start] === 0x2e) return Buffer.alloc(0);
  const rel = Buffer.from(raw.subarray(start, end));
  try {
    assertSafeTarRelPathBytes(rel);
  } catch {
    throw new Error(
      `Source tar returned an unsafe member name ${JSON.stringify(raw.toString('utf8'))}`
    );
  }
  return rel;
}

function displayAndBytes(rel: Buffer): { relPath: string; relPathBytes?: Buffer } {
  const relPath = rel.toString('utf8');
  if (Buffer.from(relPath, 'utf8').equals(rel)) return { relPath };
  // Non-UTF-8: keep the exact bytes for the archive; relPath is display-only.
  return { relPath, relPathBytes: rel };
}

function linkTargetFields(header: ParsedTarHeader): Pick<TarEntry, 'linkTarget' | 'linkTargetBytes'> {
  const text = header.linknameBytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(header.linknameBytes)) return { linkTarget: text };
  return { linkTarget: text, linkTargetBytes: header.linknameBytes };
}

function gunzipIterable(source: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
  const gunzip = createGunzip();
  pipeline(Readable.from(source), gunzip, () => {
    // Errors surface through the gunzip iterator.
  });
  return gunzip as AsyncIterable<Buffer>;
}

type DeferredHardlink = {
  rel: Buffer;
  relPath: string;
  relPathBytes?: Buffer;
  /** Link target as tar wrote it (relative to the tar working directory). */
  target: Buffer;
};

export function createFullTarPathProducer(
  options: CreateFullTarPathProducerOptions
): FullTarPathProducer {
  const source = options.source;
  const matcher = createExcludeMatcher(options.excludePatterns);
  const warnings: string[] = [];
  let entries = 0;
  let files = 0;
  let fileBytes = 0;
  let excluded = 0;
  let skippedSpecial = 0;
  let skippedOther = 0;
  let hardlinkedFiles = 0;
  let wireBytes = 0;

  const keepOwnerNames = source.kind === 'server';
  const ownerFields = (header: ParsedTarHeader) => ({
    mode: header.mode,
    uid: header.uid,
    gid: header.gid,
    // The local incremental adapter writes empty owner names; match it so both
    // producers emit byte-identical headers (and chunks) for the same file.
    uname: keepOwnerNames ? header.uname : '',
    gname: keepOwnerNames ? header.gname : '',
  });

  const countingStream = (stream: AsyncIterable<Buffer>): AsyncIterable<Buffer> =>
    (async function* () {
      for await (const chunk of stream) {
        wireBytes += chunk.length;
        yield chunk;
      }
    })();

  async function* runTarPass(
    ctx: MemberProducerContext,
    command: string,
    label: string,
    stdin: Buffer | undefined,
    onMembers: (members: AsyncIterable<ParsedTarMember>) => AsyncIterable<MemberItem>
  ): AsyncIterable<MemberItem> {
    const handle = await source.run({
      command,
      stdin,
      signal: ctx.signal,
      bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
      label,
      stderrLimit: MAX_TAR_STDERR_BYTES,
    });
    let finished = false;
    try {
      const raw = countingStream(handle.stdout);
      const bytes = source.gzip ? gunzipIterable(raw) : raw;
      yield* onMembers(tarMembers(bytes, { ignoreZeros: true }));
      ctx.signal.throwIfAborted();
      const completion = await handle.completion;
      finished = true;
      ctx.signal.throwIfAborted();
      if (completion.spawnError) {
        throw new Error(`${label} failed: ${completion.spawnError.message}`);
      }
      const policy = evaluateSourceTarExit(completion.code, completion.signal, completion.stderr);
      if (!policy.ok) {
        throw sourceTarError(label, completion.code, completion.signal, completion.stderr);
      }
      for (const warning of policy.warnings) warnings.push(warning);
    } finally {
      if (!finished) {
        try {
          handle.kill();
        } catch {
          // Already gone.
        }
      }
    }
  }

  async function* produceImpl(ctx: MemberProducerContext): AsyncIterable<MemberItem> {
    ctx.signal.throwIfAborted();
    const deferred: DeferredHardlink[] = [];
    let sawMember = false;

    const fileItem = (entry: TarEntry, data: AsyncIterable<Buffer>): MemberItem => {
      files += 1;
      fileBytes += entry.size;
      let mismatch = false;
      return {
        kind: 'bytes',
        data: tarMemberBytes(entry, options.rootName, data, {
          onStreamMismatch: () => {
            if (!mismatch) {
              mismatch = true;
              throw new Error(
                `Source tar member ${JSON.stringify(entry.relPath)} is shorter than its header`
              );
            }
          },
        }),
      };
    };

    const mainMembers = async function* (
      members: AsyncIterable<ParsedTarMember>
    ): AsyncIterable<MemberItem> {
      for await (const member of members) {
        ctx.signal.throwIfAborted();
        const header = member.header;
        if (header.sparse || header.typeflag === 'S') {
          throw new Error(
            `Source tar contains a sparse file (${JSON.stringify(header.name)}); sparse files are not supported by the full-tar fallback`
          );
        }
        if (source.rootType === 'file') {
          if (sawMember) {
            throw new Error(
              `Source tar returned more than one member for a single-file source (${JSON.stringify(header.name)})`
            );
          }
          sawMember = true;
          entries += 1;
          if (header.type === 'file' || (header.type === 'hardlink' && header.size > 0)) {
            yield fileItem(
              { relPath: '', type: 'f', size: header.size, mtime: header.mtime, ...ownerFields(header), linkTarget: '' },
              member.data
            );
          } else if (header.type === 'symlink') {
            yield {
              kind: 'bytes',
              data: tarMemberBytes(
                { relPath: '', type: 'l', size: 0, mtime: header.mtime, ...ownerFields(header), ...linkTargetFields(header) },
                options.rootName
              ),
            };
          } else {
            throw new Error(
              `Source path changed type while it was read (tar member type ${JSON.stringify(header.typeflag)})`
            );
          }
          continue;
        }

        const rel = normalizeSourceMemberName(header.nameBytes);
        const names = displayAndBytes(rel);
        const isRoot = rel.length === 0;
        sawMember = true;
        if (isRoot) {
          if (header.type !== 'directory') {
            throw new Error('Source tar root entry is not a directory');
          }
        } else if (matcher(names.relPath, header.type === 'directory')) {
          excluded += 1;
          continue;
        }
        entries += 1;
        switch (header.type) {
          case 'directory':
            yield {
              kind: 'bytes',
              data: tarMemberBytes(
                { ...names, type: 'd', size: 0, mtime: header.mtime, ...ownerFields(header) },
                options.rootName
              ),
            };
            break;
          case 'file':
            yield fileItem(
              { ...names, type: 'f', size: header.size, mtime: header.mtime, ...ownerFields(header), linkTarget: '' },
              member.data
            );
            break;
          case 'symlink':
            yield {
              kind: 'bytes',
              data: tarMemberBytes(
                { ...names, type: 'l', size: 0, mtime: header.mtime, ...ownerFields(header), ...linkTargetFields(header) },
                options.rootName
              ),
            };
            break;
          case 'hardlink':
            if (header.size > 0) {
              // pax hard link written with its data: a regular file here.
              hardlinkedFiles += 1;
              yield fileItem(
                { ...names, type: 'f', size: header.size, mtime: header.mtime, ...ownerFields(header), linkTarget: '' },
                member.data
              );
            } else {
              deferred.push({ rel, ...names, target: header.linknameBytes });
            }
            break;
          case 'special':
            skippedSpecial += 1;
            entries -= 1;
            break;
          default:
            if (header.size > 0) {
              throw new Error(
                `Source tar returned an unsupported member type ${JSON.stringify(header.typeflag)} with data (${JSON.stringify(header.name)})`
              );
            }
            skippedOther += 1;
            entries -= 1;
        }
      }
    };

    yield* runTarPass(ctx, buildFullTarCommand(source), 'Source tar stream', undefined, mainMembers);
    if (!sawMember) {
      throw new Error('Source tar stream produced no entries');
    }

    if (deferred.length > 0) {
      // Hard links: the data was not repeated in the stream. Read each link
      // target again (one tar per name) and store it under the link's name.
      const targets = deferred.map((item) => {
        let target = item.target;
        if (target.includes(0x0a)) {
          throw new Error(
            `Hard link target ${JSON.stringify(target.toString('utf8'))} contains a newline; cannot re-read it`
          );
        }
        if (target[0] === 0x2f) {
          throw new Error(
            `Hard link target ${JSON.stringify(target.toString('utf8'))} is absolute`
          );
        }
        if (!(target.length >= 2 && target[0] === 0x2e && target[1] === 0x2f)) {
          target = Buffer.concat([Buffer.from('./'), target]);
        }
        return target;
      });
      const expected = targets.map((target) => normalizeSourceMemberName(target));
      const stdin = Buffer.concat(targets.flatMap((target) => [target, Buffer.from('\n')]));
      const hardlinkMembers = async function* (
        members: AsyncIterable<ParsedTarMember>
      ): AsyncIterable<MemberItem> {
        const iterator = members[Symbol.asyncIterator]();
        let lookahead: IteratorResult<ParsedTarMember> | null = null;
        const peek = async () => {
          if (lookahead === null) lookahead = await iterator.next();
          return lookahead;
        };
        try {
          for (let i = 0; i < deferred.length; i += 1) {
            ctx.signal.throwIfAborted();
            const link = deferred[i]!;
            const next = await peek();
            if (next.done || !normalizeSourceMemberName(next.value.header.nameBytes).equals(expected[i]!)) {
              warnings.push(
                `warning: hard link ${link.relPath}: target ${expected[i]!.toString('utf8')} could not be read again; skipped`
              );
              continue;
            }
            lookahead = null;
            const header = next.value.header;
            if (header.type !== 'file') {
              warnings.push(
                `warning: hard link ${link.relPath}: target ${expected[i]!.toString('utf8')} is no longer a regular file; skipped`
              );
              continue;
            }
            entries += 1;
            hardlinkedFiles += 1;
            yield fileItem(
              {
                relPath: link.relPath,
                relPathBytes: link.relPathBytes,
                type: 'f',
                size: header.size,
                mtime: header.mtime,
                ...ownerFields(header),
                linkTarget: '',
              },
              next.value.data
            );
          }
          const trailing = await peek();
          if (!trailing.done) {
            throw new Error(
              `Hard-link tar pass returned unexpected member ${JSON.stringify(trailing.value.header.name)}`
            );
          }
        } finally {
          await iterator.return?.();
        }
      };
      yield* runTarPass(ctx, buildHardlinkTarCommand(source), 'Source tar (hard links)', stdin, hardlinkMembers);
    }

    ctx.signal.throwIfAborted();
    const endMarker = Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
    yield {
      kind: 'bytes',
      data: (async function* () {
        yield endMarker;
      })(),
    };
  }

  const factory: DedupLandingMembersFactory = () => ({
    produce: (ctx) => produceImpl(ctx),
    extraLog: () => {
      const lines: string[] = [];
      for (const warning of warnings.slice(0, MAX_WARNING_LINES)) {
        lines.push(`Full source tar: ${warning}`);
      }
      if (warnings.length > MAX_WARNING_LINES) {
        lines.push(`Full source tar: and ${warnings.length - MAX_WARNING_LINES} more warnings`);
      }
      if (hardlinkedFiles > 0) {
        lines.push(`Hardlinks stored as separate files: ${hardlinkedFiles}`);
      }
      let summary = `Full source tar: ${entries} entries, ${files} files (${formatBytes(fileBytes)}) read, ${excluded} excluded`;
      if (skippedSpecial > 0) summary += `, ${skippedSpecial} special files skipped`;
      if (skippedOther > 0) summary += `, ${skippedOther} other members skipped`;
      summary += source.gzip
        ? `; wire: gzip (${formatBytes(wireBytes)})`
        : `; wire: uncompressed (${formatBytes(wireBytes)})`;
      lines.push(summary);
      return lines;
    },
  });

  return { factory };
}

// ---------------------------------------------------------------------------
// Source probing
// ---------------------------------------------------------------------------

const PROBE_DIR = '__LAZYBACKUP_FT_DIR__';
const PROBE_FILE = '__LAZYBACKUP_FT_FILE__';
const PROBE_GZIP = '__LAZYBACKUP_FT_GZIP__';

export type FullTarRemoteProbe = {
  rootType: 'directory' | 'file';
  gzip: boolean;
};

/** One round-trip: is the source a directory or a file, and is gzip available? */
export async function probeFullTarRemoteSource(
  exec: (
    command: string,
    options?: { signal?: AbortSignal }
  ) => Promise<{ code: number | null; stdout: string | Buffer; stderr: string }>,
  remotePath: string,
  signal?: AbortSignal
): Promise<FullTarRemoteProbe> {
  signal?.throwIfAborted();
  const word = remotePathShellWord(remotePath);
  const command =
    `if test -d ${word}; then echo ${PROBE_DIR}; elif test -e ${word}; then echo ${PROBE_FILE}; fi; ` +
    `if command -v gzip >/dev/null 2>&1; then echo ${PROBE_GZIP}; fi; true`;
  const result = await exec(command, { signal });
  signal?.throwIfAborted();
  const text =
    typeof result.stdout === 'string' ? result.stdout : Buffer.from(result.stdout).toString('utf8');
  const rootType = text.includes(PROBE_DIR)
    ? 'directory'
    : text.includes(PROBE_FILE)
      ? 'file'
      : null;
  if (!rootType) {
    const detail = result.stderr?.trim();
    throw new Error(
      `Source path not found on the server: ${remotePath}${detail ? ` (${detail})` : ''}`
    );
  }
  return { rootType, gzip: text.includes(PROBE_GZIP) };
}

/** Local source root type (symlinks followed, like `cd`/`tar` of the path). */
export async function probeFullTarLocalSource(localPath: string): Promise<'directory' | 'file'> {
  let stat;
  try {
    stat = await fs.stat(localPath);
  } catch (error) {
    throw new Error(
      `Cannot read source path ${localPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  throw new Error(`Unsupported source path type: ${localPath}`);
}

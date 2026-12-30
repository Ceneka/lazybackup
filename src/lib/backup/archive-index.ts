/**
 * Local, disposable archive member index for browsing and selective restore.
 *
 * Stored on the LazyBackup host only (never at the destination — the frozen
 * destination format must not leak encrypted backup file names):
 *
 *   `<instanceDataDir>/cache/archive-index/<historyId>.ndjson.gz`
 *
 * Format: gzip'd newline-delimited JSON, streamed on write and read:
 *
 *   {"format":"lazybackup-archive-index","version":1,"historyId":…,"artifactPath":…,"artifactSha256":…,"sourceType":…,"createdAt":…}
 *   {"path":"dir/a.txt","type":"file","size":5,"mtime":…,"mode":…,"tarStart":0,"dataStart":512}
 *   {"end":true,"entries":N}
 *
 * `path` is relative to the backup root (the single archive root folder of
 * path backups is stripped). Non-UTF-8 names keep their exact bytes in
 * `pathB64` / `linkTargetB64`. `tarStart` is the offset in the uncompressed
 * tar stream of the member's first header block (GNU L/K and pax extension
 * headers included); `dataStart` is the offset of its data. The index is bound
 * to the artifact path + sha256; any mismatch or parse error makes it corrupt
 * and it is rebuilt.
 */
import { createHash, randomBytes } from 'crypto';
import type { Dirent } from 'fs';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createGunzip, gzipSync } from 'zlib';
import { z } from 'zod';
import {
  applyTarPaxRecords,
  isZeroTarBlock,
  parsePaxRecords,
  parseTarHeaderBlock,
  stripTarTrailingNuls,
  tarLongHeaderKind,
  tarMembers,
  type ParsedTarHeader,
  type PaxRecords,
} from '@/lib/dedup/tar-reader';
import { TAR_BLOCK_SIZE } from '@/lib/dedup/tar-writer';
import {
  resolveArchiveIndexCacheRoot,
  type RawSizesCacheOptions,
} from '@/lib/dedup/raw-sizes';
import type { RawRangeReader } from '@/lib/dedup/materialize';

export const ARCHIVE_INDEX_FORMAT = 'lazybackup-archive-index' as const;
export const ARCHIVE_INDEX_VERSION = 1 as const;
export const ARCHIVE_INDEX_SUFFIX = '.ndjson.gz';
export const ARCHIVE_INDEX_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
export const ARCHIVE_INDEX_CACHE_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const MAX_ARCHIVE_INDEX_ENTRIES = 4_000_000;
export const MAX_ARCHIVE_INDEX_LINE_BYTES = 256 * 1024;
const MAX_EXTENSION_PAYLOAD = 4 * 1024 * 1024;
const WRITE_BATCH_CHARS = 1024 * 1024;
const GZIP_LEVEL = 3;
const TEMP_NAME_RE = /^\..+\.[0-9a-f]{12}\.tmp$/;

export type ArchiveEntryType =
  | 'file'
  | 'dir'
  | 'symlink'
  | 'hardlink'
  | 'special'
  | 'other';

export type ArchiveIndexEntry = {
  /** Normalized path relative to the backup root (lossy UTF-8 for non-UTF-8 names). */
  path: string;
  /** Base64 of the exact path bytes when they are not valid UTF-8. */
  pathB64?: string;
  type: ArchiveEntryType;
  size: number;
  mtime: number;
  mode: number;
  linkTarget?: string;
  linkTargetB64?: string;
  /** Uncompressed tar offset of the member's first header block. */
  tarStart: number;
  /** Uncompressed tar offset of the member's data. */
  dataStart: number;
};

export const archiveIndexHeaderSchema = z.strictObject({
  format: z.literal(ARCHIVE_INDEX_FORMAT),
  version: z.literal(ARCHIVE_INDEX_VERSION),
  historyId: z.string().min(1),
  artifactPath: z.string().min(1),
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  sourceType: z.enum(['path', 'docker_volume']),
  createdAt: z.string().min(1),
});

export type ArchiveIndexHeader = z.infer<typeof archiveIndexHeaderSchema>;

export class ArchiveIndexCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveIndexCorruptError';
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HISTORY_ID_RE = /^[A-Za-z0-9._-]+$/;

function assertArchiveIndexHistoryId(historyId: string): string {
  if (
    typeof historyId !== 'string' ||
    !historyId ||
    historyId === '.' ||
    historyId === '..' ||
    historyId.includes('/') ||
    historyId.includes('\\') ||
    historyId.includes('\0') ||
    !HISTORY_ID_RE.test(historyId)
  ) {
    throw new Error(`Invalid history id for archive index: ${JSON.stringify(historyId)}`);
  }
  return historyId;
}

type ArchiveIndexGlobal = typeof globalThis & { __lazybackupArchiveIndexTempRoot?: string };

/**
 * Cache root, or a private temp folder when the instance has no data dir
 * (`DATABASE_URL` unset or not a file). An index has to live somewhere: without
 * one, Browse files would build it again on every poll and never finish. The
 * startup temp sweep removes folders of earlier processes.
 */
function archiveIndexRoot(options: RawSizesCacheOptions = {}): string | null {
  const root = resolveArchiveIndexCacheRoot(options);
  if (root || options.root === null) return root;
  const g = globalThis as ArchiveIndexGlobal;
  g.__lazybackupArchiveIndexTempRoot ??= path.join(
    os.tmpdir(),
    `lazybackup-archive-index-${randomBytes(8).toString('hex')}`
  );
  return g.__lazybackupArchiveIndexTempRoot;
}

export function resolveArchiveIndexDir(
  options: RawSizesCacheOptions = {}
): string | null {
  const root = archiveIndexRoot(options);
  return root ? path.join(root, 'indexes') : null;
}

export function resolveArchiveIndexPath(
  historyId: string,
  options: RawSizesCacheOptions = {}
): string | null {
  const id = assertArchiveIndexHistoryId(historyId);
  const dir = resolveArchiveIndexDir(options);
  return dir ? path.join(dir, `${id}${ARCHIVE_INDEX_SUFFIX}`) : null;
}

export function archiveIndexHistoryIdFromFileName(name: string): string | null {
  if (name.startsWith('.') || !name.endsWith(ARCHIVE_INDEX_SUFFIX)) return null;
  const id = name.slice(0, -ARCHIVE_INDEX_SUFFIX.length);
  if (!id || !HISTORY_ID_RE.test(id)) return null;
  return id;
}

// ---------------------------------------------------------------------------
// Path normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a tar member's raw name bytes into a relative backup path:
 * strips leading `./`, `.` segments, empty segments and trailing slashes;
 * rejects NUL bytes, absolute paths and `..` traversal. Returns '' for the
 * root itself.
 */
export function normalizeArchivePathBytes(raw: Buffer): Buffer {
  if (raw.includes(0)) {
    throw new Error('Unsafe archive member: path contains a NUL byte');
  }
  if (raw.length > 0 && raw[0] === 0x2f) {
    throw new Error(
      `Unsafe archive member: absolute path ${JSON.stringify(raw.toString('utf8'))}`
    );
  }
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= raw.length; i += 1) {
    if (i === raw.length || raw[i] === 0x2f) {
      const segment = raw.subarray(start, i);
      if (segment.length > 0 && !(segment.length === 1 && segment[0] === 0x2e)) {
        if (segment.length === 2 && segment[0] === 0x2e && segment[1] === 0x2e) {
          throw new Error(
            `Unsafe archive member: path traversal ${JSON.stringify(raw.toString('utf8'))}`
          );
        }
        parts.push(segment);
      }
      start = i + 1;
    }
  }
  if (parts.length === 0) return Buffer.alloc(0);
  const out: Buffer[] = [];
  parts.forEach((part, index) => {
    if (index > 0) out.push(Buffer.from('/'));
    out.push(part);
  });
  return Buffer.concat(out);
}

function bytesToStoredPath(bytes: Buffer): { path: string; pathB64?: string } {
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(bytes)) return { path: text };
  return { path: text, pathB64: bytes.toString('base64') };
}

function entryPathBytes(entry: Pick<ArchiveIndexEntry, 'path' | 'pathB64'>): Buffer {
  if (entry.pathB64) return Buffer.from(entry.pathB64, 'base64');
  return Buffer.from(entry.path, 'utf8');
}

function entryLinkBytes(entry: Pick<ArchiveIndexEntry, 'linkTarget' | 'linkTargetB64'>): Buffer {
  if (entry.linkTargetB64) return Buffer.from(entry.linkTargetB64, 'base64');
  return Buffer.from(entry.linkTarget ?? '', 'utf8');
}

function entryType(header: ParsedTarHeader): ArchiveEntryType {
  if (header.sparse) return 'other';
  switch (header.typeflag) {
    case '0':
      return header.name.endsWith('/') ? 'dir' : 'file';
    case '7':
      return 'file';
    case '5':
      return 'dir';
    case '2':
      return 'symlink';
    case '1':
      return 'hardlink';
    case '3':
    case '4':
    case '6':
      return 'special';
    default:
      return header.type === 'file'
        ? 'file'
        : header.type === 'directory'
          ? 'dir'
          : header.type === 'symlink'
            ? 'symlink'
            : header.type === 'hardlink'
              ? 'hardlink'
              : header.type === 'special'
                ? 'special'
                : 'other';
  }
}

/** Build one index entry from a parsed tar member header + offsets. */
export function archiveEntryFromHeader(
  header: ParsedTarHeader,
  tarStart: number,
  dataStart: number,
  pathOverride?: Buffer
): ArchiveIndexEntry | null {
  const rawPath = pathOverride ?? header.nameBytes;
  const normalized = normalizeArchivePathBytes(rawPath);
  if (normalized.length === 0) return null;
  const storedPath = bytesToStoredPath(normalized);
  const entry: ArchiveIndexEntry = {
    path: storedPath.path,
    ...(storedPath.pathB64 ? { pathB64: storedPath.pathB64 } : {}),
    type: entryType(header),
    size: header.type === 'file' || header.type === 'hardlink' ? header.size : 0,
    mtime: header.mtime,
    mode: header.mode,
    tarStart,
    dataStart,
  };
  if (header.type === 'symlink' || header.type === 'hardlink') {
    if (header.linknameBytes.length > 0) {
      const linkText = header.linknameBytes.toString('utf8');
      entry.linkTarget = linkText;
      if (!Buffer.from(linkText, 'utf8').equals(header.linknameBytes)) {
        entry.linkTargetB64 = header.linknameBytes.toString('base64');
      }
    }
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Line codec
// ---------------------------------------------------------------------------

function isUint(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const ENTRY_REQUIRED_KEYS = [
  'path',
  'type',
  'size',
  'mtime',
  'mode',
  'tarStart',
  'dataStart',
] as const;
const ENTRY_OPTIONAL_KEYS = ['pathB64', 'linkTarget', 'linkTargetB64'] as const;
const ENTRY_TYPES: ReadonlySet<string> = new Set([
  'file',
  'dir',
  'symlink',
  'hardlink',
  'special',
  'other',
]);

function parseLine(line: Buffer, lineNumber: number): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8'));
  } catch (error) {
    throw new ArchiveIndexCorruptError(
      `line ${lineNumber}: invalid JSON: ${describeError(error)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ArchiveIndexCorruptError(`line ${lineNumber}: expected an object`);
  }
  return parsed as Record<string, unknown>;
}

function parseEntryLine(
  object: Record<string, unknown>,
  lineNumber: number
): ArchiveIndexEntry {
  const what = `line ${lineNumber}`;
  for (const key of ENTRY_REQUIRED_KEYS) {
    if (!(key in object)) {
      throw new ArchiveIndexCorruptError(`${what}: missing field ${key}`);
    }
  }
  for (const key of Object.keys(object)) {
    if (
      !(ENTRY_REQUIRED_KEYS as readonly string[]).includes(key) &&
      !(ENTRY_OPTIONAL_KEYS as readonly string[]).includes(key)
    ) {
      throw new ArchiveIndexCorruptError(`${what}: unexpected field ${key}`);
    }
  }
  const pathValue = object.path;
  const type = object.type;
  if (typeof pathValue !== 'string' || pathValue.length === 0) {
    throw new ArchiveIndexCorruptError(`${what}: invalid path`);
  }
  if (typeof type !== 'string' || !ENTRY_TYPES.has(type)) {
    throw new ArchiveIndexCorruptError(`${what}: invalid type`);
  }
  if (
    !isUint(object.size) ||
    typeof object.mtime !== 'number' ||
    !Number.isSafeInteger(object.mtime) ||
    !isUint(object.mode) ||
    !isUint(object.tarStart) ||
    !isUint(object.dataStart)
  ) {
    throw new ArchiveIndexCorruptError(`${what}: invalid numeric field`);
  }
  if (object.dataStart < object.tarStart) {
    throw new ArchiveIndexCorruptError(`${what}: dataStart before tarStart`);
  }
  if (object.pathB64 !== undefined && typeof object.pathB64 !== 'string') {
    throw new ArchiveIndexCorruptError(`${what}: invalid pathB64`);
  }
  if (object.linkTarget !== undefined && typeof object.linkTarget !== 'string') {
    throw new ArchiveIndexCorruptError(`${what}: invalid linkTarget`);
  }
  if (object.linkTargetB64 !== undefined && typeof object.linkTargetB64 !== 'string') {
    throw new ArchiveIndexCorruptError(`${what}: invalid linkTargetB64`);
  }
  const entry: ArchiveIndexEntry = {
    path: pathValue,
    ...(object.pathB64 !== undefined ? { pathB64: object.pathB64 as string } : {}),
    type: type as ArchiveEntryType,
    size: object.size,
    mtime: object.mtime,
    mode: object.mode,
    tarStart: object.tarStart,
    dataStart: object.dataStart,
  };
  if (object.linkTarget !== undefined) entry.linkTarget = object.linkTarget as string;
  if (object.linkTargetB64 !== undefined) {
    entry.linkTargetB64 = object.linkTargetB64 as string;
  }
  return entry;
}

function serializeEntry(entry: ArchiveIndexEntry): string {
  const out: Record<string, unknown> = {
    path: entry.path,
    type: entry.type,
    size: entry.size,
    mtime: entry.mtime,
    mode: entry.mode,
    tarStart: entry.tarStart,
    dataStart: entry.dataStart,
  };
  if (entry.pathB64) out.pathB64 = entry.pathB64;
  if (entry.linkTarget !== undefined) out.linkTarget = entry.linkTarget;
  if (entry.linkTargetB64) out.linkTargetB64 = entry.linkTargetB64;
  return JSON.stringify(out);
}

/** Bounded newline splitter over a byte stream. Every line must end with `\n`. */
async function* splitLines(
  source: AsyncIterable<Buffer>,
  maxLineBytes: number
): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let pending = 0;
  for await (const chunk of source) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline < 0) break;
      const piece = chunk.subarray(start, newline);
      if (pending + piece.byteLength > maxLineBytes) {
        throw new ArchiveIndexCorruptError(`line exceeds ${maxLineBytes} bytes`);
      }
      if (parts.length === 0) {
        yield piece;
      } else {
        parts.push(piece);
        const line = Buffer.concat(parts, pending + piece.byteLength);
        parts = [];
        pending = 0;
        yield line;
      }
      start = newline + 1;
    }
    if (start < chunk.byteLength) {
      const rest = chunk.subarray(start);
      pending += rest.byteLength;
      if (pending > maxLineBytes) {
        throw new ArchiveIndexCorruptError(`line exceeds ${maxLineBytes} bytes`);
      }
      parts.push(rest);
    }
  }
  if (pending > 0) throw new ArchiveIndexCorruptError('truncated (last line has no newline)');
}

// ---------------------------------------------------------------------------
// Streaming reader
// ---------------------------------------------------------------------------

export class ArchiveIndexReader {
  readonly header: ArchiveIndexHeader;
  private readonly lines: AsyncGenerator<Buffer>;
  private readonly closeStreams: () => void;
  private lineNumber: number;
  private entries = 0;
  private done = false;

  /** @internal use {@link openArchiveIndexReader}. */
  constructor(
    header: ArchiveIndexHeader,
    lines: AsyncGenerator<Buffer>,
    closeStreams: () => void,
    lineNumber: number
  ) {
    this.header = header;
    this.lines = lines;
    this.closeStreams = closeStreams;
    this.lineNumber = lineNumber;
  }

  private async nextLine(): Promise<Buffer | null> {
    let result: IteratorResult<Buffer>;
    try {
      result = await this.lines.next();
    } catch (error) {
      if (error instanceof ArchiveIndexCorruptError) throw error;
      throw new ArchiveIndexCorruptError(describeError(error));
    }
    if (result.done) return null;
    this.lineNumber += 1;
    return result.value;
  }

  /** Next entry, or null once the trailer matched and the file ended. */
  async nextEntry(): Promise<ArchiveIndexEntry | null> {
    if (this.done) return null;
    const line = await this.nextLine();
    if (!line) throw new ArchiveIndexCorruptError('truncated (no trailer)');
    const object = parseLine(line, this.lineNumber);
    if ('end' in object) {
      if (
        Object.keys(object).length !== 2 ||
        object.end !== true ||
        object.entries !== this.entries
      ) {
        throw new ArchiveIndexCorruptError(
          `line ${this.lineNumber}: trailer does not match (${this.entries} entries read)`
        );
      }
      if ((await this.nextLine()) !== null) {
        throw new ArchiveIndexCorruptError(`line ${this.lineNumber}: data after the trailer`);
      }
      this.done = true;
      return null;
    }
    if (this.entries >= MAX_ARCHIVE_INDEX_ENTRIES) {
      throw new ArchiveIndexCorruptError(
        `index exceeds ${MAX_ARCHIVE_INDEX_ENTRIES} entries`
      );
    }
    const entry = parseEntryLine(object, this.lineNumber);
    this.entries += 1;
    return entry;
  }

  async close(): Promise<void> {
    this.done = true;
    this.closeStreams();
    try {
      await this.lines.return(undefined);
    } catch {
      // closing a failed stream is not an error
    }
  }
}

export type ArchiveIndexOpenResult =
  | { status: 'ok'; reader: ArchiveIndexReader }
  | { status: 'missing' }
  | { status: 'disabled' }
  | { status: 'corrupt'; reason: string };

export async function openArchiveIndexReader(
  historyId: string,
  options: RawSizesCacheOptions = {}
): Promise<ArchiveIndexOpenResult> {
  const indexPath = resolveArchiveIndexPath(historyId, options);
  if (!indexPath) return { status: 'disabled' };
  try {
    await fs.access(indexPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', reason: describeError(error) };
  }
  const file = createReadStream(indexPath, { highWaterMark: 1024 * 1024 });
  const gunzip = createGunzip({ chunkSize: 256 * 1024 });
  file.on('error', (error) => gunzip.destroy(error));
  file.pipe(gunzip);
  const closeStreams = () => {
    file.unpipe(gunzip);
    file.destroy();
    gunzip.destroy();
  };
  const lines = splitLines(gunzip as AsyncIterable<Buffer>, MAX_ARCHIVE_INDEX_LINE_BYTES);
  try {
    let first: IteratorResult<Buffer>;
    try {
      first = await lines.next();
    } catch (error) {
      if (error instanceof ArchiveIndexCorruptError) throw error;
      throw new ArchiveIndexCorruptError(`invalid gzip: ${describeError(error)}`);
    }
    if (first.done) throw new ArchiveIndexCorruptError('empty archive index');
    const parsed = archiveIndexHeaderSchema.safeParse(parseLine(first.value, 1));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ArchiveIndexCorruptError(
        `header: ${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'schema mismatch'}`
      );
    }
    if (parsed.data.historyId !== historyId) {
      throw new ArchiveIndexCorruptError('header historyId does not match file name');
    }
    return {
      status: 'ok',
      reader: new ArchiveIndexReader(parsed.data, lines, closeStreams, 1),
    };
  } catch (error) {
    closeStreams();
    await lines.return(undefined).catch(() => {});
    return { status: 'corrupt', reason: describeError(error) };
  }
}

// ---------------------------------------------------------------------------
// Streaming writer
// ---------------------------------------------------------------------------

export class ArchiveIndexWriter {
  private readonly handle: fs.FileHandle;
  private readonly tempPath: string;
  private readonly finalPath: string;
  private entries = 0;
  private closed = false;
  private handleClosed = false;
  private pending: string[] = [];
  private pendingLength = 0;

  /** @internal use {@link openArchiveIndexWriter}. */
  constructor(args: { handle: fs.FileHandle; tempPath: string; finalPath: string }) {
    this.handle = args.handle;
    this.tempPath = args.tempPath;
    this.finalPath = args.finalPath;
  }

  private async writeLine(text: string): Promise<void> {
    if (Buffer.byteLength(text, 'utf8') + 1 > MAX_ARCHIVE_INDEX_LINE_BYTES) {
      throw new Error(`Archive index line exceeds ${MAX_ARCHIVE_INDEX_LINE_BYTES} bytes`);
    }
    this.pending.push(text, '\n');
    this.pendingLength += text.length + 1;
    if (this.pendingLength >= WRITE_BATCH_CHARS) await this.flushPending();
  }

  private async flushPending(): Promise<void> {
    if (this.pending.length === 0) return;
    const batch = Buffer.from(this.pending.join(''), 'utf8');
    this.pending = [];
    this.pendingLength = 0;
    const member = gzipSync(batch, { level: GZIP_LEVEL });
    let offset = 0;
    while (offset < member.byteLength) {
      const { bytesWritten } = await this.handle.write(
        member,
        offset,
        member.byteLength - offset
      );
      offset += bytesWritten;
    }
  }

  /** @internal */
  async writeHeader(header: ArchiveIndexHeader): Promise<void> {
    await this.writeLine(JSON.stringify(archiveIndexHeaderSchema.parse(header)));
  }

  async addEntry(entry: ArchiveIndexEntry): Promise<void> {
    if (this.closed) throw new Error('Archive index writer is closed');
    if (this.entries >= MAX_ARCHIVE_INDEX_ENTRIES) {
      throw new Error(`Archive index exceeds ${MAX_ARCHIVE_INDEX_ENTRIES} entries`);
    }
    await this.writeLine(serializeEntry(entry));
    this.entries += 1;
  }

  get entryCount(): number {
    return this.entries;
  }

  async commit(): Promise<void> {
    if (this.closed) throw new Error('Archive index writer is closed');
    try {
      await this.writeLine(JSON.stringify({ end: true, entries: this.entries }));
      await this.flushPending();
      this.closed = true;
      await this.handle.sync().catch(() => {});
      this.handleClosed = true;
      await this.handle.close();
      await fs.chmod(this.tempPath, 0o600).catch(() => {});
      await fs.rename(this.tempPath, this.finalPath);
    } catch (error) {
      await this.abort();
      throw error;
    }
  }

  async abort(): Promise<void> {
    this.closed = true;
    this.pending = [];
    this.pendingLength = 0;
    if (!this.handleClosed) {
      this.handleClosed = true;
      await this.handle.close().catch(() => {});
    }
    await fs.unlink(this.tempPath).catch(() => {});
  }
}

export async function openArchiveIndexWriter(
  historyId: string,
  header: ArchiveIndexHeader,
  options: RawSizesCacheOptions = {}
): Promise<ArchiveIndexWriter | null> {
  const finalPath = resolveArchiveIndexPath(historyId, options);
  if (!finalPath) return null;
  const dir = path.dirname(finalPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await sweepStaleArchiveIndexTemps(dir).catch(() => 0);
  const tempPath = path.join(
    dir,
    `.${path.basename(finalPath)}.${randomBytes(6).toString('hex')}.tmp`
  );
  const handle = await fs.open(tempPath, 'wx', 0o600);
  const writer = new ArchiveIndexWriter({ handle, tempPath, finalPath });
  try {
    await writer.writeHeader(header);
  } catch (error) {
    await writer.abort();
    throw error;
  }
  return writer;
}

/** Remove `.<name>.<hex>.tmp` leftovers older than `maxAgeMs` from the index dir. */
export async function sweepStaleArchiveIndexTemps(
  indexDir: string | null,
  now: Date = new Date(),
  maxAgeMs: number = ARCHIVE_INDEX_TEMP_MAX_AGE_MS
): Promise<number> {
  if (!indexDir) return 0;
  let entries: Dirent[];
  try {
    entries = (await fs.readdir(indexDir, { withFileTypes: true })) as Dirent[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !TEMP_NAME_RE.test(entry.name)) continue;
    const full = path.join(indexDir, entry.name);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile() || now.getTime() - stat.mtimeMs < maxAgeMs) continue;
      await fs.unlink(full);
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export type BuildArchiveIndexBaseOptions = {
  historyId: string;
  artifactPath: string;
  artifactSha256: string | null;
  sourceType: 'path' | 'docker_volume';
  /** For path archives: single root folder name to strip (if present). */
  candidateRootName?: string | null;
  signal?: AbortSignal;
  cacheRoot?: string | null;
  createdAt?: string;
  /** Optional progress callback (uncompressed bytes processed). */
  onProgress?: (info: { processedBytes: number; totalBytes: number | null }) => void;
};

function indexHeaderFromOptions(options: BuildArchiveIndexBaseOptions): ArchiveIndexHeader {
  return {
    format: ARCHIVE_INDEX_FORMAT,
    version: ARCHIVE_INDEX_VERSION,
    historyId: options.historyId,
    artifactPath: options.artifactPath,
    artifactSha256: options.artifactSha256,
    sourceType: options.sourceType,
    createdAt: options.createdAt ?? new Date().toISOString(),
  };
}

type RootStripper = {
  /** Decide and apply root-folder stripping for a normalized member path. */
  apply(entry: ArchiveIndexEntry, rawPath: Buffer): ArchiveIndexEntry | null;
};

function createRootStripper(candidateRootName: string | null | undefined): RootStripper {
  const candidate = candidateRootName?.trim() || null;
  let prefix: Buffer | null | undefined = undefined; // undefined = undecided
  const candidateBytes = candidate ? Buffer.from(candidate, 'utf8') : null;
  return {
    apply(entry, rawPath) {
      if (!candidateBytes) return entry;
      if (prefix === undefined) {
        if (rawPath.equals(candidateBytes)) {
          if (entry.type === 'dir') {
            prefix = Buffer.concat([candidateBytes, Buffer.from('/')]);
            return null;
          }
          prefix = null;
          return entry;
        }
        const withSlash = Buffer.concat([candidateBytes, Buffer.from('/')]);
        if (rawPath.length > withSlash.length && rawPath.subarray(0, withSlash.length).equals(withSlash)) {
          prefix = withSlash;
        } else {
          prefix = null;
          return entry;
        }
      }
      if (prefix === null) return entry;
      if (rawPath.equals(candidateBytes)) return null;
      if (rawPath.subarray(0, prefix.length).equals(prefix)) {
        const stripped = rawPath.subarray(prefix.length);
        if (stripped.length === 0) return null;
        const stored = bytesToStoredPath(stripped);
        return {
          ...entry,
          path: stored.path,
          ...(stored.pathB64 ? { pathB64: stored.pathB64 } : {}),
        };
      }
      return entry;
    },
  };
}

function normalizeEntryForIndex(
  entry: ArchiveIndexEntry,
  rawPath: Buffer,
  stripper: RootStripper
): ArchiveIndexEntry | null {
  return stripper.apply(entry, rawPath);
}

/**
 * Streaming path mapper for consumers that walk a tar stream directly:
 * normalizes member paths and strips the single archive root folder of path
 * backups exactly like the index builder. Returns null for the root itself.
 */
export function createArchivePathMapper(
  candidateRootName: string | null | undefined
): (header: ParsedTarHeader) => { path: string; pathB64?: string; bytes: Buffer } | null {
  const stripper = createRootStripper(candidateRootName);
  return (header) => {
    const normalized = normalizeArchivePathBytes(header.nameBytes);
    if (normalized.length === 0) return null;
    const entry = archiveEntryFromHeader(header, 0, 0);
    if (!entry) return null;
    const rawPath = normalized;
    const adjusted = stripper.apply(entry, rawPath);
    if (!adjusted) return null;
    const bytes = entryPathBytes(adjusted);
    return {
      path: adjusted.path,
      ...(adjusted.pathB64 ? { pathB64: adjusted.pathB64 } : {}),
      bytes,
    };
  };
}

/**
 * Build the index from a sequential uncompressed tar stream (one full pass).
 * Returns the entry count; the cache file is written atomically at commit.
 */
export async function buildArchiveIndexFromTarStream(
  options: BuildArchiveIndexBaseOptions & {
    tar: AsyncIterable<Buffer>;
  }
): Promise<{ entries: number }> {
  const writer = await openArchiveIndexWriter(
    options.historyId,
    indexHeaderFromOptions(options),
    { root: options.cacheRoot }
  );
  if (!writer) {
    // Cache disabled: still consume nothing (callers can treat as no-op).
    return { entries: 0 };
  }
  const stripper = createRootStripper(options.candidateRootName);
  let endReason: 'marker' | 'eof' | null = null;
  let processedBytes = 0;
  const countedTar = (async function* (): AsyncGenerator<Buffer, void, void> {
    for await (const chunk of options.tar) {
      options.signal?.throwIfAborted();
      processedBytes += chunk.length;
      options.onProgress?.({ processedBytes, totalBytes: null });
      yield chunk;
    }
  })();
  try {
    for await (const member of tarMembers(countedTar, {
      onEnd: (reason) => {
        endReason = reason;
      },
    })) {
      options.signal?.throwIfAborted();
      const header = member.header;
      const entry = archiveEntryFromHeader(
        header,
        member.tarStart,
        member.dataStart
      );
      if (entry) {
        const rawPath = normalizeArchivePathBytes(header.nameBytes);
        const adjusted = normalizeEntryForIndex(entry, rawPath, stripper);
        if (adjusted) await writer.addEntry(adjusted);
      }
      // Member data is drained by tarMembers when we advance the iterator.
    }
    options.signal?.throwIfAborted();
    if (endReason !== 'marker') {
      throw new Error('Archive index build failed: tar archive has no end-of-archive marker (truncated?)');
    }
    await writer.commit();
    const writtenPath = resolveArchiveIndexPath(options.historyId, { root: options.cacheRoot });
    await enforceArchiveIndexCacheCap({
      root: options.cacheRoot,
      keepPaths: writtenPath ? [writtenPath] : [],
    });
    return { entries: writer.entryCount };
  } catch (error) {
    await writer.abort();
    throw error;
  }
}

function padding(size: number): number {
  return (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
}

/**
 * Build the index from a random-access raw range reader using per-chunk raw
 * sizes: only tar header blocks (and extension headers) are read, large file
 * bodies are skipped without touching their chunks.
 */
export async function buildArchiveIndexFromRawRanges(
  options: BuildArchiveIndexBaseOptions & {
    reader: RawRangeReader;
  }
): Promise<{ entries: number }> {
  const writer = await openArchiveIndexWriter(
    options.historyId,
    indexHeaderFromOptions(options),
    { root: options.cacheRoot }
  );
  if (!writer) return { entries: 0 };
  const stripper = createRootStripper(options.candidateRootName);
  const totalSize = options.reader.size;
  const read = async (offset: number, length: number): Promise<Buffer> => {
    if (offset + length > totalSize) {
      throw new Error(
        `Archive index build failed: tar header at ${offset} extends past the archive end ${totalSize}`
      );
    }
    return options.reader.readBuffer(offset, length, { signal: options.signal });
  };
  let offset = 0;
  let pendingLongName: Buffer | null = null;
  let pendingLongLink: Buffer | null = null;
  let pendingPax: PaxRecords | null = null;
  let globalPax: PaxRecords | null = null;
  let pendingStart: number | null = null;
  let sawZero = false;
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      if (offset === totalSize) break;
      if (offset + TAR_BLOCK_SIZE > totalSize) {
        throw new Error('Archive index build failed: truncated tar header block');
      }
      const blockStart = offset;
      const block = await read(offset, TAR_BLOCK_SIZE);
      offset += TAR_BLOCK_SIZE;
      if (isZeroTarBlock(block)) {
        sawZero = true;
        break;
      }
      const longKind = tarLongHeaderKind(block);
      const flag = block[156];
      if (longKind || flag === 0x78 || flag === 0x58 || flag === 0x67) {
        if (pendingStart === null) pendingStart = blockStart;
        const extensionHeader = parseTarHeaderBlock(block);
        const size = extensionHeader.size;
        if (!Number.isInteger(size) || size < 0 || size > MAX_EXTENSION_PAYLOAD) {
          throw new Error('Archive index build failed: invalid tar extension header');
        }
        const padded = size + padding(size);
        const payloadRaw = size > 0 ? await read(offset, size) : Buffer.alloc(0);
        offset += padded;
        if (offset > totalSize) {
          throw new Error('Archive index build failed: truncated tar extension payload');
        }
        if (longKind === 'long-name') {
          pendingLongName = Buffer.from(stripTarTrailingNuls(payloadRaw));
        } else if (longKind === 'long-link') {
          pendingLongLink = Buffer.from(stripTarTrailingNuls(payloadRaw));
        } else if (flag === 0x78 || flag === 0x58) {
          pendingPax = parsePaxRecords(payloadRaw);
        } else if (flag === 0x67) {
          const records = parsePaxRecords(payloadRaw);
          globalPax = new Map([...(globalPax ?? new Map()), ...records]);
        }
        continue;
      }
      const header = parseTarHeaderBlock(block);
      if (pendingLongName !== null) {
        header.nameBytes = pendingLongName;
        header.name = pendingLongName.toString('utf8');
      }
      if (pendingLongLink !== null) {
        header.linknameBytes = pendingLongLink;
        header.linkname = pendingLongLink.toString('utf8');
      }
      if (globalPax) applyTarPaxRecords(header, globalPax, { global: true });
      if (pendingPax) applyTarPaxRecords(header, pendingPax, { global: false });
      pendingLongName = null;
      pendingLongLink = null;
      pendingPax = null;
      const tarStart = pendingStart ?? blockStart;
      pendingStart = null;
      const dataStart = offset;
      const dataSize = header.size;
      if (!Number.isSafeInteger(dataSize) || dataSize < 0) {
        throw new Error('Archive index build failed: invalid tar member size');
      }
      const memberEnd = dataStart + dataSize + padding(dataSize);
      if (memberEnd > totalSize) {
        throw new Error(
          `Archive index build failed: tar member ${JSON.stringify(header.name)} extends past the archive end`
        );
      }
      const entry = archiveEntryFromHeader(header, tarStart, dataStart);
      if (entry) {
        const rawPath = normalizeArchivePathBytes(header.nameBytes);
        const adjusted = normalizeEntryForIndex(entry, rawPath, stripper);
        if (adjusted) await writer.addEntry(adjusted);
      }
      offset = memberEnd;
      options.onProgress?.({ processedBytes: offset, totalBytes: totalSize });
    }
    options.signal?.throwIfAborted();
    if (!sawZero) {
      throw new Error('Archive index build failed: tar archive has no end-of-archive marker (truncated?)');
    }
    await writer.commit();
    const writtenPath = resolveArchiveIndexPath(options.historyId, { root: options.cacheRoot });
    await enforceArchiveIndexCacheCap({
      root: options.cacheRoot,
      keepPaths: writtenPath ? [writtenPath] : [],
    });
    return { entries: writer.entryCount };
  } catch (error) {
    await writer.abort();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------

export async function removeArchiveIndex(
  historyId: string,
  options: RawSizesCacheOptions = {}
): Promise<boolean> {
  let target: string | null;
  try {
    target = resolveArchiveIndexPath(historyId, options);
  } catch {
    return false;
  }
  if (!target) return false;
  try {
    await fs.unlink(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function removeAllArchiveIndexes(
  options: RawSizesCacheOptions = {}
): Promise<number> {
  const root = archiveIndexRoot(options);
  if (!root) return 0;
  let removed = 0;
  const dirs = [path.join(root, 'indexes'), path.join(root, 'raws')];
  for (const dir of dirs) {
    let entries: Dirent[];
    try {
      entries = (await fs.readdir(dir, { withFileTypes: true })) as Dirent[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      await fs.unlink(path.join(dir, entry.name)).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

type CacheFile = { full: string; size: number; mtimeMs: number };

async function collectCacheFiles(root: string): Promise<CacheFile[]> {
  const out: CacheFile[] = [];
  for (const sub of ['indexes', 'raws']) {
    const dir = path.join(root, sub);
    let entries: Dirent[];
    try {
      entries = (await fs.readdir(dir, { withFileTypes: true })) as Dirent[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = await fs.lstat(full);
        if (st.isFile()) out.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Raced with cleanup.
      }
    }
  }
  return out;
}

/**
 * Keep the archive-index cache (indexes + raw-size tables) under `maxBytes`,
 * deleting least-recently-used files first (mtime; `keepPaths` are never
 * removed). Returns the number of files removed.
 */
export async function enforceArchiveIndexCacheCap(
  options: RawSizesCacheOptions & {
    maxBytes?: number;
    keepPaths?: readonly string[];
    now?: Date;
  } = {}
): Promise<number> {
  const root = archiveIndexRoot(options);
  if (!root) return 0;
  const maxBytes = options.maxBytes ?? ARCHIVE_INDEX_CACHE_MAX_BYTES;
  const keep = new Set(options.keepPaths ?? []);
  const files = await collectCacheFiles(root);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (total <= maxBytes) return 0;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const file of files) {
    if (total <= maxBytes) break;
    if (keep.has(file.full)) continue;
    try {
      await fs.unlink(file.full);
      total -= file.size;
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep trying the other files.
      }
    }
  }
  return removed;
}

/**
 * Janitor pass: remove indexes whose history row is gone, stale temp files,
 * and enforce the cache size cap. Returns removed count.
 */
export async function sweepArchiveIndexCache(options: {
  liveHistoryIds: ReadonlySet<string>;
  cacheRoot?: string | null;
  now?: Date;
  maxBytes?: number;
}): Promise<number> {
  const root = archiveIndexRoot({ root: options.cacheRoot });
  if (!root) return 0;
  const now = options.now ?? new Date();
  let removed = 0;
  const indexDir = path.join(root, 'indexes');
  await sweepStaleArchiveIndexTemps(indexDir, now).catch(() => 0);
  await sweepStaleArchiveIndexTemps(path.join(root, 'raws'), now).catch(() => 0);
  let entries: Dirent[];
  try {
    entries = (await fs.readdir(indexDir, { withFileTypes: true })) as Dirent[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const id = archiveIndexHistoryIdFromFileName(entry.name);
    if (!id) continue;
    if (options.liveHistoryIds.has(id)) continue;
    try {
      await fs.unlink(path.join(indexDir, entry.name));
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  removed += await enforceArchiveIndexCacheCap({
    root: options.cacheRoot,
    maxBytes: options.maxBytes,
    now: options.now,
  });
  return removed;
}

/** Read the whole index into memory (tests/tools only: O(entries) memory). */
export async function readArchiveIndex(
  historyId: string,
  options: RawSizesCacheOptions = {}
): Promise<
  | { status: 'ok'; header: ArchiveIndexHeader; entries: ArchiveIndexEntry[] }
  | { status: 'missing' | 'disabled' | 'corrupt'; reason?: string }
> {
  const opened = await openArchiveIndexReader(historyId, options);
  if (opened.status !== 'ok') return opened;
  const reader = opened.reader;
  const entries: ArchiveIndexEntry[] = [];
  try {
    for (;;) {
      const entry = await reader.nextEntry();
      if (!entry) break;
      entries.push(entry);
    }
  } catch (error) {
    return { status: 'corrupt', reason: describeError(error) };
  } finally {
    await reader.close();
  }
  return { status: 'ok', header: reader.header, entries };
}

/** Stream all entries of an index, validating header binding against expected values. */
export async function* scanArchiveIndex(
  historyId: string,
  expected: { artifactPath: string; artifactSha256: string | null },
  options: RawSizesCacheOptions = {}
): AsyncGenerator<ArchiveIndexEntry, void, void> {
  const opened = await openArchiveIndexReader(historyId, options);
  if (opened.status === 'missing') throw new ArchiveIndexCorruptError('missing');
  if (opened.status === 'disabled') throw new ArchiveIndexCorruptError('disabled');
  if (opened.status === 'corrupt') throw new ArchiveIndexCorruptError(opened.reason);
  const reader = opened.reader;
  try {
    if (
      reader.header.artifactPath !== expected.artifactPath ||
      reader.header.artifactSha256 !== expected.artifactSha256
    ) {
      throw new ArchiveIndexCorruptError('index does not match the artifact path/sha256');
    }
    for (;;) {
      const entry = await reader.nextEntry();
      if (!entry) break;
      yield entry;
    }
  } finally {
    await reader.close();
  }
}

export function archiveEntryPathBytes(entry: ArchiveIndexEntry): Buffer {
  return entryPathBytes(entry);
}

export function archiveEntryLinkTargetBytes(entry: ArchiveIndexEntry): Buffer {
  return entryLinkBytes(entry);
}

/** Exact member end offset in the uncompressed tar (data + padding). */
export function archiveEntryEnd(entry: ArchiveIndexEntry): number {
  return entry.dataStart + entry.size + padding(entry.size);
}

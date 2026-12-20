/**
 * Local per-backup catalog for incremental deduplicated path backups.
 *
 * Stored on the LazyBackup host like the Git mirror cache:
 *   `<instanceDataDir>/cache/dedup-catalog/<configId>.ndjson.gz`
 *
 * The catalog remembers, for every regular file in the last successful run,
 * the source metadata that produced its tar header plus the chunk refs that
 * were landed. A file is reused without fetching only when every metadata field
 * still matches and every chunk id is present in the destination store. The
 * catalog is bound to the chunker algorithm, archive root name, destination
 * (kind + endpoint id + normalized path), source identity (kind, server id,
 * normalized source path, normalized sorted exclude patterns) and chunk-key
 * fingerprint; any change resets it (full fetch). Writes are atomic
 * (temp + fsync + rename, 0600) and only happen after the manifest was written
 * successfully.
 *
 * Format v3 is gzip'd newline-delimited JSON, read and written as a stream so
 * neither side ever holds the whole file:
 *
 *   {"format":"lazybackup-dedup-catalog","version":3,"algorithm":…,"refMode":"id"|"id+sha256",…identity}
 *   {"path":"dir/a.txt","size":5,…metadata,"refs":3,"data":"<base64 of up to 65,536 packed refs>"}
 *   {"more":"<base64 of the next ≤ 65,536 refs of the same file>"}   (only when refs > 65,536)
 *   {"end":true,"files":N,"refs":M}
 *
 * A packed ref is `rawSize` (u32 LE) + the 32-byte chunk id, plus the 32-byte
 * plaintext sha256 when ids are keyed HMACs (`refMode: "id+sha256"`, encrypted
 * destinations); unencrypted ids are the plaintext sha256 (`refMode: "id"`).
 * File lines are in strictly increasing UTF-8 byte order of `path` (the order
 * the producer lists, so planning is a merge-join). Any parse error, order or
 * count violation, over-long line, bad base64 length or missing trailer makes
 * the whole catalog corrupt (the run resets it and fetches everything).
 *
 * The v2 single-JSON catalog (`<configId>.json.gz`, written by v0.9.1) is
 * not converted: a run that finds one resets (one full fetch) and the first v3
 * write removes it.
 */
import { createHash, randomBytes } from 'crypto';
import type { Dirent } from 'fs';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { createGunzip, gzipSync, type Gunzip } from 'zlib';
import { z } from 'zod';
import { expandLocalPath, instanceDataDir } from '@/lib/backup/local-paths';
import { CHUNKER_TAR_MEMBER_V1 } from './chunker';
import { chunkIdToHex, createParseGarbageHint, hexToChunkId } from './chunk-table';
import { MAX_MANIFEST_CHUNKS } from './manifest';
import { compareUtf8 } from './utf8-order';

export const DEDUP_CATALOG_FORMAT = 'lazybackup-dedup-catalog' as const;
export const DEDUP_CATALOG_VERSION = 3 as const;
export const DEDUP_CATALOG_ALGORITHM = CHUNKER_TAR_MEMBER_V1.algorithm;
/** Packed refs per file/continuation line. */
export const DEDUP_CATALOG_REFS_PER_LINE = 65_536;
/** Longest accepted line (65,536 encrypted refs in base64 ≈ 5.9 MB + metadata). */
export const MAX_DEDUP_CATALOG_LINE_BYTES = 8 * 1024 * 1024;
/**
 * Refs per file and per catalog. Catalog refs are a subset of one archive's
 * chunks, which the manifest caps at the same number.
 */
export const MAX_DEDUP_CATALOG_REFS = MAX_MANIFEST_CHUNKS;
/** Temp files older than this in the catalog dir are leftovers of a crash. */
export const DEDUP_CATALOG_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

const CATALOG_SUFFIX = '.ndjson.gz';
const LEGACY_CATALOG_SUFFIX = '.json.gz';
const TEMP_NAME_RE = /^\..+\.[0-9a-f]{12}\.tmp$/;
/** Characters of queued lines compressed into one gzip member. */
const WRITE_BATCH_CHARS = 4 * 1024 * 1024;
/** Base64 refs barely compress: level 3 is as small as 6 and much faster. */
const CATALOG_GZIP_LEVEL = 3;
/**
 * Line bytes between full GC hints (see createParseGarbageHint). Writing makes
 * more garbage per byte (line strings, batch string and buffer, gzip output).
 */
const CATALOG_READ_GARBAGE_HINT_BYTES = 32 * 1024 * 1024;
const CATALOG_WRITE_GARBAGE_HINT_BYTES = 16 * 1024 * 1024;

export type DedupCatalogRefMode = 'id' | 'id+sha256';

/** Packed ref size for a ref mode (see `PACKED_REF_*` in `land.ts`). */
export function dedupCatalogRecordBytes(mode: DedupCatalogRefMode): 36 | 68 {
  return mode === 'id' ? 36 : 68;
}

export function dedupCatalogRefModeForRecordBytes(recordBytes: number): DedupCatalogRefMode {
  if (recordBytes === 36) return 'id';
  if (recordBytes === 68) return 'id+sha256';
  throw new Error(`Invalid packed ref size: ${recordBytes}`);
}

export const dedupCatalogHeaderSchema = z.strictObject({
  format: z.literal(DEDUP_CATALOG_FORMAT),
  version: z.literal(DEDUP_CATALOG_VERSION),
  algorithm: z.literal(DEDUP_CATALOG_ALGORITHM),
  refMode: z.enum(['id', 'id+sha256']),
  sourceKind: z.string().min(1),
  sourceServerId: z.string().min(1).nullable(),
  sourcePath: z.string().min(1),
  excludePatterns: z.array(z.string()),
  rootName: z.string().min(1),
  destinationKey: z.string().min(1),
  keyFingerprint: z.string().min(1),
});

export type DedupCatalogHeader = z.infer<typeof dedupCatalogHeaderSchema>;

export type DedupCatalogFileMeta = {
  size: number;
  mtime: string;
  ctime: string;
  ino: string;
  mode: number;
  uid: number;
  gid: number;
  uname: string;
  gname: string;
};

export type DedupCatalogChunkRef = {
  id: string;
  rawSize: number;
  plainSha256: string;
};

export type DedupCatalogFileEntry = DedupCatalogFileMeta & {
  chunks: DedupCatalogChunkRef[];
};

/** Whole catalog in memory: tests and tools only (the producer streams). */
export type DedupCatalog = Omit<DedupCatalogHeader, 'format'> & {
  files: Record<string, DedupCatalogFileEntry>;
};

export type DedupCatalogLocationOptions = {
  /** Override the catalog directory (`null` disables the catalog). Tests use this. */
  catalogDir?: string | null;
};

export class DedupCatalogCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DedupCatalogCorruptError';
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertCatalogConfigId(configId: string): string {
  if (
    typeof configId !== 'string' ||
    !configId ||
    configId === '.' ||
    configId === '..' ||
    /[\0/\\]/.test(configId)
  ) {
    throw new Error(`Invalid backup config id for dedup catalog: ${JSON.stringify(configId)}`);
  }
  return configId;
}

/** `<instanceDataDir>/cache/dedup-catalog`, or null when there is no file DB/data dir. */
export function dedupCatalogRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  void env;
  const dataDir = instanceDataDir();
  return dataDir ? path.join(dataDir, 'cache', 'dedup-catalog') : null;
}

function resolveCatalogDir(options: DedupCatalogLocationOptions): string | null {
  if (options.catalogDir !== undefined) {
    return options.catalogDir === null ? null : expandLocalPath(options.catalogDir);
  }
  return dedupCatalogRootFromEnv();
}

export function resolveDedupCatalogPath(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): string | null {
  const id = assertCatalogConfigId(configId);
  const root = resolveCatalogDir(options);
  return root ? path.join(root, `${id}${CATALOG_SUFFIX}`) : null;
}

/** Path of the v2 catalog written by v0.9.1 (`<id>.json.gz`), removed by the first v3 write. */
export function resolveLegacyDedupCatalogPath(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): string | null {
  const id = assertCatalogConfigId(configId);
  const root = resolveCatalogDir(options);
  return root ? path.join(root, `${id}${LEGACY_CATALOG_SUFFIX}`) : null;
}

/** Config id of a catalog file name (current or legacy), else null. */
export function dedupCatalogConfigIdFromFileName(name: string): string | null {
  if (name.startsWith('.')) return null;
  for (const suffix of [CATALOG_SUFFIX, LEGACY_CATALOG_SUFFIX]) {
    if (name.endsWith(suffix) && name.length > suffix.length) {
      return name.slice(0, -suffix.length);
    }
  }
  return null;
}

/** Chunk-key fingerprint for the catalog: sha256 of the HMAC key, or `plain`. */
export function keyFingerprintForChunkKey(chunkKey: Buffer | null): string {
  if (!chunkKey) return 'plain';
  return createHash('sha256').update(chunkKey).digest('hex');
}

export type DedupCatalogSourceIdentity = {
  sourceKind: string;
  sourceServerId: string | null;
  sourcePath: string;
  excludePatterns: readonly string[];
};

export type DedupCatalogExpected = DedupCatalogSourceIdentity & {
  rootName: string;
  destinationKey: string;
  keyFingerprint: string;
};

/** Canonical exclude-pattern identity: deduplicated, CR-trimmed, sorted. */
export function normalizeDedupCatalogExcludePatterns(
  patterns: readonly string[]
): string[] {
  return [
    ...new Set(
      patterns
        .map((pattern) => {
          let normalized = pattern.replace(/\r$/, '');
          while (normalized.startsWith('./')) normalized = normalized.slice(2);
          return normalized;
        })
        .filter((pattern) => pattern.length > 0)
    ),
  ].sort();
}

export function dedupCatalogHeader(
  expected: DedupCatalogExpected,
  refMode: DedupCatalogRefMode
): DedupCatalogHeader {
  return {
    format: DEDUP_CATALOG_FORMAT,
    version: DEDUP_CATALOG_VERSION,
    algorithm: DEDUP_CATALOG_ALGORITHM,
    refMode,
    sourceKind: expected.sourceKind,
    sourceServerId: expected.sourceServerId,
    sourcePath: expected.sourcePath,
    excludePatterns: normalizeDedupCatalogExcludePatterns(expected.excludePatterns),
    rootName: expected.rootName,
    destinationKey: expected.destinationKey,
    keyFingerprint: expected.keyFingerprint,
  };
}

export function emptyDedupCatalog(
  expected: DedupCatalogExpected,
  refMode: DedupCatalogRefMode = expected.keyFingerprint === 'plain' ? 'id' : 'id+sha256'
): DedupCatalog {
  const { format: _format, ...header } = dedupCatalogHeader(expected, refMode);
  void _format;
  return { ...header, files: {} };
}

export type DedupCatalogMismatch =
  | 'algorithm'
  | 'root'
  | 'destination'
  | 'key'
  | 'source'
  | 'exclude';

/** Why a stored catalog cannot be reused for this run, or null when compatible. */
export function dedupCatalogMismatch(
  catalog: Pick<
    DedupCatalogHeader,
    | 'algorithm'
    | 'rootName'
    | 'destinationKey'
    | 'keyFingerprint'
    | 'sourceKind'
    | 'sourceServerId'
    | 'sourcePath'
    | 'excludePatterns'
  >,
  expected: DedupCatalogExpected
): DedupCatalogMismatch | null {
  if (catalog.algorithm !== DEDUP_CATALOG_ALGORITHM) return 'algorithm';
  if (catalog.rootName !== expected.rootName) return 'root';
  if (catalog.destinationKey !== expected.destinationKey) return 'destination';
  if (catalog.keyFingerprint !== expected.keyFingerprint) return 'key';
  if (
    catalog.sourceKind !== expected.sourceKind ||
    (catalog.sourceServerId ?? null) !== (expected.sourceServerId ?? null) ||
    catalog.sourcePath !== expected.sourcePath
  ) {
    return 'source';
  }
  const storedExcludes = normalizeDedupCatalogExcludePatterns(catalog.excludePatterns);
  const expectedExcludes = normalizeDedupCatalogExcludePatterns(expected.excludePatterns);
  if (
    storedExcludes.length !== expectedExcludes.length ||
    storedExcludes.some((pattern, index) => pattern !== expectedExcludes[index])
  ) {
    return 'exclude';
  }
  return null;
}

export const DEDUP_CATALOG_MISMATCH_LABEL: Record<DedupCatalogMismatch, string> = {
  algorithm: 'chunker algorithm changed',
  root: 'archive root changed',
  destination: 'destination changed',
  key: 'encryption key or recipients changed',
  source: 'source changed',
  exclude: 'exclude patterns changed',
};

// ---------------------------------------------------------------------------
// Line codec
// ---------------------------------------------------------------------------

const FILE_LINE_KEYS = [
  'path',
  'size',
  'mtime',
  'ctime',
  'ino',
  'mode',
  'uid',
  'gid',
  'uname',
  'gname',
  'refs',
  'data',
] as const;

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

function decodeRefs(value: unknown, refCount: number, recordBytes: number, what: string): Buffer {
  const bytes = refCount * recordBytes;
  if (typeof value !== 'string' || value.length !== base64Length(bytes)) {
    throw new DedupCatalogCorruptError(`${what}: bad refs base64 length`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.byteLength !== bytes) {
    throw new DedupCatalogCorruptError(`${what}: bad refs base64 length`);
  }
  return decoded;
}

function isUint(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertValidMeta(meta: DedupCatalogFileMeta, what: string): void {
  if (
    !isUint(meta.size) ||
    typeof meta.mtime !== 'string' ||
    typeof meta.ctime !== 'string' ||
    typeof meta.ino !== 'string' ||
    !isUint(meta.mode) ||
    !isUint(meta.uid) ||
    !isUint(meta.gid) ||
    typeof meta.uname !== 'string' ||
    typeof meta.gname !== 'string'
  ) {
    throw new DedupCatalogCorruptError(`${what}: invalid file metadata`);
  }
}

/** Check that every packed ref has a valid `rawSize` (1..chunker max). */
function assertValidRecords(records: Uint8Array, recordBytes: number, what: string): void {
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  for (let offset = 0; offset < records.byteLength; offset += recordBytes) {
    const rawSize = view.getUint32(offset, true);
    if (rawSize < 1 || rawSize > CHUNKER_TAR_MEMBER_V1.max) {
      throw new DedupCatalogCorruptError(`${what}: invalid chunk size ${rawSize}`);
    }
  }
}

function parseLine(line: Buffer, lineNumber: number): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8'));
  } catch (error) {
    throw new DedupCatalogCorruptError(`line ${lineNumber}: invalid JSON: ${describeError(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DedupCatalogCorruptError(`line ${lineNumber}: expected an object`);
  }
  return parsed as Record<string, unknown>;
}

function keyCount(object: Record<string, unknown>): number {
  let count = 0;
  for (const key in object) {
    if (Object.prototype.hasOwnProperty.call(object, key)) count += 1;
  }
  return count;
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
        throw new DedupCatalogCorruptError(`line exceeds ${maxLineBytes} bytes`);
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
        throw new DedupCatalogCorruptError(`line exceeds ${maxLineBytes} bytes`);
      }
      parts.push(rest);
    }
  }
  if (pending > 0) throw new DedupCatalogCorruptError('truncated (last line has no newline)');
}

// ---------------------------------------------------------------------------
// Streaming reader
// ---------------------------------------------------------------------------

export type DedupCatalogFileHead = DedupCatalogFileMeta & {
  relPath: string;
  /** Number of packed refs of the file (≥ 1). */
  refCount: number;
};

/**
 * Pull reader over a v3 catalog. Call {@link nextFile} until it returns null
 * (trailer validated, end of file reached); after each file head optionally
 * call {@link readRefs} once to receive its packed refs (otherwise they are
 * validated and skipped). Any violation throws {@link DedupCatalogCorruptError}
 * (I/O and gzip errors are rethrown as corrupt too). Always {@link close}.
 */
export class DedupCatalogReader {
  readonly header: DedupCatalogHeader;
  readonly recordBytes: 36 | 68;
  private readonly lines: AsyncGenerator<Buffer>;
  private readonly closeStreams: () => void;
  private lineNumber: number;
  private files = 0;
  private refs = 0;
  private previousPath: string | null = null;
  private current: { first: Buffer | null; remaining: number; what: string } | null = null;
  private done = false;
  /** Each parsed line leaves a string + object behind: collect them in bounded batches. */
  private readonly garbageHint = createParseGarbageHint(CATALOG_READ_GARBAGE_HINT_BYTES);

  /** @internal use {@link openDedupCatalogReader}. */
  constructor(
    header: DedupCatalogHeader,
    lines: AsyncGenerator<Buffer>,
    closeStreams: () => void,
    lineNumber: number
  ) {
    this.header = header;
    this.recordBytes = dedupCatalogRecordBytes(header.refMode);
    this.lines = lines;
    this.closeStreams = closeStreams;
    this.lineNumber = lineNumber;
  }

  private async nextLine(): Promise<Buffer | null> {
    let result: IteratorResult<Buffer>;
    try {
      result = await this.lines.next();
    } catch (error) {
      if (error instanceof DedupCatalogCorruptError) throw error;
      throw new DedupCatalogCorruptError(describeError(error));
    }
    if (result.done) return null;
    this.lineNumber += 1;
    this.garbageHint(result.value.byteLength);
    return result.value;
  }

  private async readContinuation(): Promise<Buffer> {
    const current = this.current!;
    const line = await this.nextLine();
    if (!line) throw new DedupCatalogCorruptError(`${current.what}: truncated refs`);
    const object = parseLine(line, this.lineNumber);
    if (keyCount(object) !== 1 || !('more' in object)) {
      throw new DedupCatalogCorruptError(
        `line ${this.lineNumber}: expected a continuation line for ${current.what}`
      );
    }
    const count = Math.min(current.remaining, DEDUP_CATALOG_REFS_PER_LINE);
    const records = decodeRefs(object.more, count, this.recordBytes, `line ${this.lineNumber}`);
    assertValidRecords(records, this.recordBytes, `line ${this.lineNumber}`);
    current.remaining -= count;
    return records;
  }

  /** Deliver the refs of the file returned by the last {@link nextFile}, in order. */
  async readRefs(onSegment: (records: Buffer) => void): Promise<void> {
    const current = this.current;
    if (!current) throw new Error('No catalog file to read refs from');
    if (current.first) {
      const first = current.first;
      current.first = null;
      onSegment(first);
    }
    while (current.remaining > 0) onSegment(await this.readContinuation());
    this.current = null;
  }

  private async skipRefs(): Promise<void> {
    const current = this.current;
    if (!current) return;
    current.first = null;
    while (current.remaining > 0) await this.readContinuation();
    this.current = null;
  }

  /** Next file head, or null once the trailer matched and the file ended. */
  async nextFile(): Promise<DedupCatalogFileHead | null> {
    if (this.done) return null;
    await this.skipRefs();
    const line = await this.nextLine();
    if (!line) throw new DedupCatalogCorruptError('truncated (no trailer)');
    const object = parseLine(line, this.lineNumber);
    const what = `line ${this.lineNumber}`;
    if ('end' in object) {
      if (
        keyCount(object) !== 3 ||
        object.end !== true ||
        object.files !== this.files ||
        object.refs !== this.refs
      ) {
        throw new DedupCatalogCorruptError(
          `${what}: trailer does not match (${this.files} files, ${this.refs} refs read)`
        );
      }
      if ((await this.nextLine()) !== null) {
        throw new DedupCatalogCorruptError(`line ${this.lineNumber}: data after the trailer`);
      }
      this.done = true;
      return null;
    }
    if (keyCount(object) !== FILE_LINE_KEYS.length || FILE_LINE_KEYS.some((k) => !(k in object))) {
      throw new DedupCatalogCorruptError(`${what}: expected a file line`);
    }
    const relPath = object.path;
    if (typeof relPath !== 'string') {
      throw new DedupCatalogCorruptError(`${what}: path must be a string`);
    }
    if (this.previousPath !== null && compareUtf8(this.previousPath, relPath) >= 0) {
      throw new DedupCatalogCorruptError(`${what}: paths out of order`);
    }
    const refCount = object.refs;
    if (!isUint(refCount) || refCount < 1 || refCount > MAX_DEDUP_CATALOG_REFS) {
      throw new DedupCatalogCorruptError(`${what}: invalid refs count`);
    }
    if (this.refs + refCount > MAX_DEDUP_CATALOG_REFS) {
      throw new DedupCatalogCorruptError(
        `${what}: catalog exceeds ${MAX_DEDUP_CATALOG_REFS} chunk refs`
      );
    }
    const head: DedupCatalogFileHead = {
      relPath,
      size: object.size as number,
      mtime: object.mtime as string,
      ctime: object.ctime as string,
      ino: object.ino as string,
      mode: object.mode as number,
      uid: object.uid as number,
      gid: object.gid as number,
      uname: object.uname as string,
      gname: object.gname as string,
      refCount,
    };
    assertValidMeta(head, what);
    const firstCount = Math.min(refCount, DEDUP_CATALOG_REFS_PER_LINE);
    const first = decodeRefs(object.data, firstCount, this.recordBytes, what);
    assertValidRecords(first, this.recordBytes, what);
    this.previousPath = relPath;
    this.files += 1;
    this.refs += refCount;
    this.current = { first, remaining: refCount - firstCount, what: JSON.stringify(relPath) };
    return head;
  }

  async close(): Promise<void> {
    this.done = true;
    this.current = null;
    this.closeStreams();
    try {
      await this.lines.return(undefined);
    } catch {
      // closing a failed stream is not an error
    }
  }
}

export type DedupCatalogOpenResult =
  | { status: 'ok'; reader: DedupCatalogReader }
  | { status: 'missing' }
  | { status: 'disabled' }
  /** Only the v0.9.1 (v2) file exists: reset (it is removed by the next write). */
  | { status: 'legacy'; reason: string }
  | { status: 'corrupt'; reason: string };

/** Open the v3 catalog for streaming; reads and validates the header line only. */
export async function openDedupCatalogReader(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): Promise<DedupCatalogOpenResult> {
  const catalogPath = resolveDedupCatalogPath(configId, options);
  if (!catalogPath) return { status: 'disabled' };
  try {
    await fs.access(catalogPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const legacyPath = resolveLegacyDedupCatalogPath(configId, options)!;
      const legacy = await fs
        .stat(legacyPath)
        .then(() => true)
        .catch(() => false);
      return legacy
        ? { status: 'legacy', reason: 'older catalog format (v2)' }
        : { status: 'missing' };
    }
    return { status: 'corrupt', reason: describeError(error) };
  }
  const file = createReadStream(catalogPath, { highWaterMark: 1024 * 1024 });
  // Larger output chunks: the default 16 KiB is several times slower under Bun.
  const gunzip: Gunzip = createGunzip({ chunkSize: 256 * 1024 });
  file.on('error', (error) => gunzip.destroy(error));
  file.pipe(gunzip);
  const closeStreams = () => {
    file.unpipe(gunzip);
    file.destroy();
    gunzip.destroy();
  };
  const lines = splitLines(gunzip as AsyncIterable<Buffer>, MAX_DEDUP_CATALOG_LINE_BYTES);
  try {
    let first: IteratorResult<Buffer>;
    try {
      first = await lines.next();
    } catch (error) {
      if (error instanceof DedupCatalogCorruptError) throw error;
      throw new DedupCatalogCorruptError(`invalid gzip: ${describeError(error)}`);
    }
    if (first.done) throw new DedupCatalogCorruptError('empty catalog');
    const parsed = dedupCatalogHeaderSchema.safeParse(parseLine(first.value, 1));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new DedupCatalogCorruptError(
        `header: ${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'schema mismatch'}`
      );
    }
    return {
      status: 'ok',
      reader: new DedupCatalogReader(parsed.data, lines, closeStreams, 1),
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

/**
 * Streams a v3 catalog into a private temp file next to the final path;
 * {@link commit} writes the trailer, fsyncs and renames it into place (and
 * removes a legacy v2 file), {@link abort} deletes the temp file.
 *
 * Lines are compressed in ~4 MiB batches, each as its own gzip member (a
 * multi-member gzip file, read by any gunzip): synchronous zlib on a batch is
 * several times faster than the async zlib stream under Bun.
 */
export class DedupCatalogWriter {
  readonly recordBytes: 36 | 68;
  private readonly handle: fs.FileHandle;
  private readonly tempPath: string;
  private readonly finalPath: string;
  private readonly legacyPath: string;
  private readonly lineBuffer: Buffer;
  private previousPath: string | null = null;
  private files = 0;
  private refs = 0;
  private closed = false;
  private handleClosed = false;
  private pending: string[] = [];
  private pendingLength = 0;
  private readonly garbageHint = createParseGarbageHint(CATALOG_WRITE_GARBAGE_HINT_BYTES);

  /** @internal use {@link openDedupCatalogWriter}. */
  constructor(args: {
    header: DedupCatalogHeader;
    handle: fs.FileHandle;
    tempPath: string;
    finalPath: string;
    legacyPath: string;
  }) {
    this.recordBytes = dedupCatalogRecordBytes(args.header.refMode);
    this.handle = args.handle;
    this.tempPath = args.tempPath;
    this.finalPath = args.finalPath;
    this.legacyPath = args.legacyPath;
    this.lineBuffer = Buffer.allocUnsafe(DEDUP_CATALOG_REFS_PER_LINE * this.recordBytes);
  }

  /** Queue one line; full batches are compressed and written. */
  private async writeLine(text: string): Promise<void> {
    // UTF-8 needs at most 3 bytes per UTF-16 unit: only measure long lines.
    if (
      text.length * 3 + 1 > MAX_DEDUP_CATALOG_LINE_BYTES &&
      Buffer.byteLength(text, 'utf8') + 1 > MAX_DEDUP_CATALOG_LINE_BYTES
    ) {
      throw new Error(`Dedup catalog line exceeds ${MAX_DEDUP_CATALOG_LINE_BYTES} bytes`);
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
    this.garbageHint(batch.byteLength);
    const member = gzipSync(batch, { level: CATALOG_GZIP_LEVEL });
    let offset = 0;
    while (offset < member.byteLength) {
      const { bytesWritten } = await this.handle.write(member, offset, member.byteLength - offset);
      offset += bytesWritten;
    }
  }

  /** @internal */
  async writeHeader(header: DedupCatalogHeader): Promise<void> {
    await this.writeLine(JSON.stringify(dedupCatalogHeaderSchema.parse(header)));
  }

  /**
   * Append a file. Files must come in strictly increasing UTF-8 order of
   * `relPath`; `segments` must hold exactly `refCount` packed refs.
   */
  async addFile(
    relPath: string,
    meta: DedupCatalogFileMeta,
    refCount: number,
    segments: Iterable<Uint8Array>
  ): Promise<void> {
    if (this.closed) throw new Error('Dedup catalog writer is closed');
    if (typeof relPath !== 'string') throw new Error('Catalog path must be a string');
    if (this.previousPath !== null && compareUtf8(this.previousPath, relPath) >= 0) {
      throw new Error(
        `Dedup catalog paths out of order: ${JSON.stringify(relPath)} after ${JSON.stringify(this.previousPath)}`
      );
    }
    if (!Number.isSafeInteger(refCount) || refCount < 1) {
      throw new Error(`Dedup catalog file ${JSON.stringify(relPath)} needs at least one chunk`);
    }
    if (this.refs + refCount > MAX_DEDUP_CATALOG_REFS) {
      throw new Error(`Dedup catalog exceeds ${MAX_DEDUP_CATALOG_REFS} chunk refs`);
    }
    assertValidMeta(meta, JSON.stringify(relPath));
    const recordBytes = this.recordBytes;
    const capacity = this.lineBuffer.byteLength;
    let used = 0;
    let written = 0;
    let firstLine = true;
    const flush = async (): Promise<void> => {
      const data = this.lineBuffer.toString('base64', 0, used);
      written += used / recordBytes;
      used = 0;
      if (firstLine) {
        firstLine = false;
        await this.writeLine(
          JSON.stringify({
            path: relPath,
            size: meta.size,
            mtime: meta.mtime,
            ctime: meta.ctime,
            ino: meta.ino,
            mode: meta.mode,
            uid: meta.uid,
            gid: meta.gid,
            uname: meta.uname,
            gname: meta.gname,
            refs: refCount,
            data,
          })
        );
      } else {
        await this.writeLine(JSON.stringify({ more: data }));
      }
    };
    let supplied = 0;
    for (const segment of segments) {
      if (segment.byteLength % recordBytes !== 0) {
        throw new Error('Dedup catalog refs must be whole packed records');
      }
      supplied += segment.byteLength / recordBytes;
      if (supplied > refCount) {
        throw new Error(`Dedup catalog file ${JSON.stringify(relPath)} has more refs than declared`);
      }
      let read = 0;
      while (read < segment.byteLength) {
        const take = Math.min(segment.byteLength - read, capacity - used);
        this.lineBuffer.set(segment.subarray(read, read + take), used);
        used += take;
        read += take;
        if (used === capacity) await flush();
      }
    }
    if (supplied !== refCount) {
      throw new Error(`Dedup catalog file ${JSON.stringify(relPath)} has fewer refs than declared`);
    }
    if (used > 0) await flush();
    if (written !== refCount) throw new Error('Internal error: catalog ref count mismatch');
    this.previousPath = relPath;
    this.files += 1;
    this.refs += refCount;
  }

  /** Trailer + fsync + atomic rename; removes a legacy v2 catalog. */
  async commit(): Promise<void> {
    if (this.closed) throw new Error('Dedup catalog writer is closed');
    try {
      await this.writeLine(JSON.stringify({ end: true, files: this.files, refs: this.refs }));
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
    await fs.unlink(this.legacyPath).catch(() => {});
  }

  /** Discard the temp file (idempotent). */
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

/** Remove `.<name>.<hex>.tmp` leftovers older than `maxAgeMs` from the catalog dir. */
export async function sweepStaleDedupCatalogTemps(
  catalogDir: string | null,
  now: Date = new Date(),
  maxAgeMs: number = DEDUP_CATALOG_TEMP_MAX_AGE_MS
): Promise<number> {
  if (!catalogDir) return 0;
  let entries: Dirent[];
  try {
    entries = (await fs.readdir(catalogDir, { withFileTypes: true })) as Dirent[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !TEMP_NAME_RE.test(entry.name)) continue;
    const full = path.join(catalogDir, entry.name);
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

/** Start writing a catalog (null when the catalog is disabled). */
export async function openDedupCatalogWriter(
  configId: string,
  header: DedupCatalogHeader,
  options: DedupCatalogLocationOptions = {}
): Promise<DedupCatalogWriter | null> {
  const finalPath = resolveDedupCatalogPath(configId, options);
  if (!finalPath) return null;
  const legacyPath = resolveLegacyDedupCatalogPath(configId, options)!;
  const dir = path.dirname(finalPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await sweepStaleDedupCatalogTemps(dir).catch(() => 0);
  const tempPath = path.join(
    dir,
    `.${path.basename(finalPath)}.${randomBytes(6).toString('hex')}.tmp`
  );
  const handle = await fs.open(tempPath, 'wx', 0o600);
  const writer = new DedupCatalogWriter({ header, handle, tempPath, finalPath, legacyPath });
  try {
    await writer.writeHeader(header);
  } catch (error) {
    await writer.abort();
    throw error;
  }
  return writer;
}

// ---------------------------------------------------------------------------
// Whole-catalog helpers (tests and tools; the producer streams)
// ---------------------------------------------------------------------------

export type DedupCatalogReadResult =
  | { catalog: DedupCatalog; status: 'ok' }
  | { catalog: null; status: 'missing' | 'disabled'; reason?: string }
  | { catalog: null; status: 'legacy' | 'corrupt'; reason: string };

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Read the whole catalog into memory (tests/tools only: O(catalog) memory). */
export async function readDedupCatalog(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): Promise<DedupCatalogReadResult> {
  const opened = await openDedupCatalogReader(configId, options);
  if (opened.status === 'missing' || opened.status === 'disabled') {
    return { catalog: null, status: opened.status };
  }
  if (opened.status !== 'ok') {
    return { catalog: null, status: opened.status, reason: opened.reason };
  }
  const reader = opened.reader;
  const { format: _format, ...header } = reader.header;
  void _format;
  const files: Record<string, DedupCatalogFileEntry> = {};
  const recordBytes = reader.recordBytes;
  try {
    for (;;) {
      const head = await reader.nextFile();
      if (!head) break;
      const chunks: DedupCatalogChunkRef[] = [];
      await reader.readRefs((records) => {
        for (let offset = 0; offset < records.byteLength; offset += recordBytes) {
          const id = chunkIdToHex(records, offset + 4);
          chunks.push({
            id,
            rawSize: records.readUInt32LE(offset),
            plainSha256: recordBytes === 36 ? id : chunkIdToHex(records, offset + 36),
          });
        }
      });
      const { relPath, refCount: _refCount, ...meta } = head;
      void _refCount;
      setOwn(files, relPath, { ...meta, chunks });
    }
  } catch (error) {
    return { catalog: null, status: 'corrupt', reason: describeError(error) };
  } finally {
    await reader.close();
  }
  return { catalog: { ...header, files }, status: 'ok' };
}

/** Write a whole in-memory catalog (tests/tools). Returns false if disabled. */
export async function writeDedupCatalog(
  configId: string,
  catalog: DedupCatalog,
  options: DedupCatalogLocationOptions = {}
): Promise<boolean> {
  const { files, ...rest } = catalog;
  const header = dedupCatalogHeaderSchema.parse({ format: DEDUP_CATALOG_FORMAT, ...rest });
  const writer = await openDedupCatalogWriter(configId, header, options);
  if (!writer) return false;
  try {
    const recordBytes = writer.recordBytes;
    const paths = Object.keys(files).sort(compareUtf8);
    for (const relPath of paths) {
      const entry = files[relPath]!;
      const records = Buffer.alloc(entry.chunks.length * recordBytes);
      entry.chunks.forEach((chunk, index) => {
        const offset = index * recordBytes;
        if (
          !Number.isInteger(chunk.rawSize) ||
          chunk.rawSize < 1 ||
          chunk.rawSize > CHUNKER_TAR_MEMBER_V1.max
        ) {
          throw new Error(`Invalid chunk size in catalog entry ${JSON.stringify(relPath)}`);
        }
        records.writeUInt32LE(chunk.rawSize, offset);
        if (!hexToChunkId(chunk.id, records, offset + 4)) {
          throw new Error(`Invalid chunk id in catalog entry ${JSON.stringify(relPath)}`);
        }
        if (recordBytes === 36) {
          if (chunk.plainSha256 !== chunk.id) {
            throw new Error(`refMode "id" requires plainSha256 === id (${JSON.stringify(relPath)})`);
          }
        } else if (!hexToChunkId(chunk.plainSha256, records, offset + 36)) {
          throw new Error(`Invalid chunk sha256 in catalog entry ${JSON.stringify(relPath)}`);
        }
      });
      const { chunks, ...meta } = entry;
      await writer.addFile(relPath, meta, chunks.length, [records]);
    }
    await writer.commit();
    return true;
  } catch (error) {
    await writer.abort();
    throw error;
  }
}

/** Remove the catalog (current and legacy name) for a deleted backup config. */
export async function removeDedupCatalog(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): Promise<boolean> {
  const catalogPath = resolveDedupCatalogPath(configId, options);
  if (!catalogPath) return false;
  for (const target of [catalogPath, resolveLegacyDedupCatalogPath(configId, options)!]) {
    try {
      await fs.unlink(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return true;
}

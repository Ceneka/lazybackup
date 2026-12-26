/**
 * Shared low-level archive content helpers for selective restore, browsing
 * and downloads:
 *  - selection path normalization/matching
 *  - opening a random-access raw range source for deduplicated artifacts
 *    (using the local raw-size cache, rebuilding it sequentially when missing)
 *  - building the archive index from an already-opened artifact
 *  - preparing a filtered temporary .tar.gz of selected archive entries
 *    (dedup raw-range reads of headers+data or one filtered sequential pass)
 *  - streaming a selection tar.gz / single member for downloads
 *
 * This module does not import `lib/backup/index.ts` (the restore pipeline
 * imports it); callers construct an {@link ArchiveContentHandle}.
 */
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createGunzip, createGzip } from 'zlib';
import type { DedupArtifactSource } from './dedup-restore';
import {
  archiveEntryEnd,
  archiveEntryLinkTargetBytes,
  archiveEntryPathBytes,
  buildArchiveIndexFromRawRanges,
  buildArchiveIndexFromTarStream,
  createArchivePathMapper,
  normalizeArchivePathBytes,
  scanArchiveIndex,
  type ArchiveIndexEntry,
} from './archive-index';
import {
  openArchiveIndexReader,
  resolveArchiveIndexPath,
} from './archive-index';
import {
  readRawSizesCache,
  writeRawSizesCache,
  type RawSizesCacheOptions,
} from '@/lib/dedup/raw-sizes';
import type { RawRangeReader } from '@/lib/dedup/materialize';
import { tarMembers, type ParsedTarHeader } from '@/lib/dedup/tar-reader';
import {
  TAR_BLOCK_SIZE,
  TAR_END_OF_ARCHIVE_BYTES,
  buildRawTarHeaderBlocks,
} from '@/lib/dedup/tar-writer';
import { restoreRequestError } from './restore-errors';
import { buildPathRestoreMemberBlocks } from './path-stream-restore';

const execFileAsync = promisify(execFile);

export type ArchiveContentHandle =
  | {
      kind: 'dedup';
      source: DedupArtifactSource;
      cleanup: () => Promise<void>;
    }
  | {
      kind: 'file';
      /** Decrypted plaintext archive file (local or downloaded). */
      localPath: string;
      tempDir: string | null;
      cleanup: () => Promise<void>;
    };

export type RawRangeSource = {
  size: number;
  read(offset: number, length: number, signal?: AbortSignal): Readable;
  readBuffer(offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
  close(): Promise<void>;
};

export const MAX_SELECTION_PATHS = 1000;

/** Normalize one relative selection path; rejects absolute paths, `..` and NUL. */
export function normalizeSelectionPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw restoreRequestError('Selection paths must be strings', 'invalid-request');
  }
  if (raw.includes('\0')) {
    throw restoreRequestError('Selection path contains a NUL byte', 'invalid-request');
  }
  if (raw.startsWith('/')) {
    throw restoreRequestError(
      `Selection path must be relative: ${JSON.stringify(raw)}`,
      'invalid-request'
    );
  }
  const parts: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw restoreRequestError(
        `Selection path must not contain "..": ${JSON.stringify(raw)}`,
        'invalid-request'
      );
    }
    parts.push(segment);
  }
  return parts.join('/');
}

/** Validate + normalize `includePaths` (1..1000 relative paths, deduplicated). */
export function normalizeSelectionPaths(input: unknown): string[] {
  if (!Array.isArray(input) || input.length < 1) {
    throw restoreRequestError(
      'includePaths must be a non-empty array of relative paths',
      'invalid-request'
    );
  }
  if (input.length > MAX_SELECTION_PATHS) {
    throw restoreRequestError(
      `includePaths supports at most ${MAX_SELECTION_PATHS} paths`,
      'invalid-request'
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') {
      throw restoreRequestError('includePaths entries must be strings', 'invalid-request');
    }
    const normalized = normalizeSelectionPath(item);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  if (out.length === 0) {
    throw restoreRequestError(
      'includePaths must contain at least one relative path',
      'invalid-request'
    );
  }
  return out;
}

export function isPathSelected(relPath: string, selection: readonly string[]): boolean {
  for (const selected of selection) {
    if (selected === '') return true;
    if (relPath === selected) return true;
    if (relPath.startsWith(`${selected}/`)) return true;
  }
  return false;
}

export function selectionHasRoot(selection: readonly string[]): boolean {
  return selection.some((item) => item === '');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Gunzip pass helpers
// ---------------------------------------------------------------------------

/**
 * Wrap a gzip byte stream as an uncompressed async iterable without letting
 * `tarMembers` close the upstream (the caller drains after the end marker to
 * run the chunk store's final size/content verification).
 */
export function openGunzipPass(
  gzipSource: Readable,
  signal?: AbortSignal
): {
  iterable: AsyncIterable<Buffer>;
  stream: Readable;
  drain: () => Promise<void>;
  destroy: (error?: Error) => void;
} {
  const gunzip = createGunzip();
  gzipSource.on('error', (error) => gunzip.destroy(error));
  gunzip.on('error', () => {
    gzipSource.destroy();
  });
  const onAbort = () => {
    const reason =
      signal?.reason instanceof Error ? signal.reason : new Error('Operation aborted');
    gzipSource.destroy(reason);
    gunzip.destroy(reason);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  gunzip.once('close', () => signal?.removeEventListener('abort', onAbort));
  gzipSource.pipe(gunzip);
  const iterator = gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const iterable: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () => iterator.next(),
      return: async () => ({ done: true as const, value: undefined }),
    }),
  };
  return {
    iterable,
    stream: gunzip,
    drain: async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
      }
    },
    destroy: (error?: Error) => {
      gzipSource.destroy(error);
      gunzip.destroy(error);
    },
  };
}

// ---------------------------------------------------------------------------
// Index build from an opened artifact handle
// ---------------------------------------------------------------------------

export type BuildIndexParams = {
  historyId: string;
  artifactPath: string;
  artifactSha256: string | null;
  sourceType: 'path' | 'docker_volume';
  candidateRootName: string | null;
  signal?: AbortSignal;
  cacheRoot?: string | null;
  /** Parent directory for a staged selection tree (selective restore). */
  tempRoot?: string;
  onProgress?: (info: { processedBytes: number; totalBytes: number | null }) => void;
};

async function collectRawSizesSequentially(
  source: DedupArtifactSource,
  signal?: AbortSignal
): Promise<number[]> {
  const rawSizes: number[] = [];
  const stream = source.open(signal, {
    onChunk: (position, raw) => {
      rawSizes[position] = raw.length;
    },
  });
  for await (const _chunk of stream) {
    signal?.throwIfAborted();
  }
  return rawSizes;
}

export async function buildArchiveIndexFromHandle(
  handle: ArchiveContentHandle,
  params: BuildIndexParams
): Promise<{ entries: number }> {
  const cacheOptions: RawSizesCacheOptions = { root: params.cacheRoot };
  const base = {
    historyId: params.historyId,
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
    sourceType: params.sourceType,
    candidateRootName: params.candidateRootName,
    signal: params.signal,
    cacheRoot: params.cacheRoot,
    onProgress: params.onProgress,
  };
  if (handle.kind === 'dedup') {
    const source = handle.source;
    const manifestSha = source.manifestSha256;
    let rawSizes = await readRawSizesCache(manifestSha, cacheOptions);
    if (rawSizes && rawSizes.length === source.manifest.chunkCount) {
      try {
        const reader = source.createRawRangeReader(rawSizes);
        return await buildArchiveIndexFromRawRanges({ ...base, reader });
      } catch (error) {
        if (params.signal?.aborted) throw error;
        // Size-table mismatch/corruption: rebuild it with a sequential pass.
        rawSizes = null;
      }
    }
    const collected: number[] = [];
    const stream = source.open(params.signal, {
      onChunk: (position, raw) => {
        collected[position] = raw.length;
      },
    });
    const pass = openGunzipPass(stream, params.signal);
    try {
      const result = await buildArchiveIndexFromTarStream({
        ...base,
        tar: pass.iterable,
        onProgress: (info) =>
          params.onProgress?.({
            processedBytes: info.processedBytes,
            totalBytes: source.rawSize,
          }),
      });
      await pass.drain();
      if (collected.length === source.manifest.chunkCount) {
        await writeRawSizesCache(manifestSha, collected, cacheOptions).catch(() => false);
      }
      return result;
    } finally {
      pass.destroy();
    }
  }

  const source = createReadStream(handle.localPath);
  const pass = openGunzipPass(source, params.signal);
  try {
    const result = await buildArchiveIndexFromTarStream({ ...base, tar: pass.iterable });
    await pass.drain();
    return result;
  } finally {
    pass.destroy();
  }
}

export type OpenArchiveHandle = (
  signal?: AbortSignal,
  options?: {
    neededChunkIndices?: readonly number[];
    lazyPeerPacks?: boolean;
  }
) => Promise<ArchiveContentHandle>;

/** Map raw artifact byte ranges to manifest chunk positions using raw sizes. */
export function computeNeededChunkIndicesForRanges(
  rawSizes: Uint32Array | readonly number[],
  ranges: ReadonlyArray<{ offset: number; length: number }>
): number[] {
  const needed = new Set<number>();
  const count = rawSizes.length;
  if (count === 0) return [];
  // Cumulative offsets (computed once; ranges are small).
  const cumulative = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) {
    cumulative[i + 1] = cumulative[i]! + rawSizes[i]!;
  }
  const findChunk = (offset: number): number => {
    let low = 0;
    let high = count - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (cumulative[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  for (const range of ranges) {
    if (range.length <= 0) continue;
    if (
      !Number.isSafeInteger(range.offset) ||
      range.offset < 0 ||
      range.offset + range.length > cumulative[count]!
    ) {
      throw new Error(
        `Range ${range.offset}+${range.length} exceeds the artifact size ${cumulative[count]}`
      );
    }
    const first = findChunk(range.offset);
    const last = findChunk(range.offset + range.length - 1);
    for (let i = first; i <= last; i += 1) needed.add(i);
  }
  return [...needed].sort((a, b) => a - b);
}

/** Build the archive index synchronously when missing/corrupt (restore jobs). */
export async function ensureArchiveIndexWithHandle(
  params: BuildIndexParams,
  openHandle: OpenArchiveHandle
): Promise<void> {
  if (await archiveIndexIsCurrent(params)) return;
  const handle = await openHandle(params.signal, { lazyPeerPacks: true });
  try {
    await buildArchiveIndexFromHandle(handle, params);
  } finally {
    await handle.cleanup().catch(() => {});
  }
}

/** Verify an existing index matches the artifact binding; removes it when corrupt. */
export async function archiveIndexIsCurrent(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'cacheRoot'>
): Promise<boolean> {
  const opened = await openArchiveIndexReader(params.historyId, { root: params.cacheRoot });
  if (opened.status === 'ok') {
    const matches =
      opened.reader.header.artifactPath === params.artifactPath &&
      opened.reader.header.artifactSha256 === params.artifactSha256;
    await opened.reader.close();
    if (matches) return true;
    await fs
      .unlink(resolveArchiveIndexPath(params.historyId, { root: params.cacheRoot })!)
      .catch(() => {});
    return false;
  }
  if (opened.status === 'corrupt') {
    await fs
      .unlink(resolveArchiveIndexPath(params.historyId, { root: params.cacheRoot })!)
      .catch(() => {});
  }
  return false;
}

// ---------------------------------------------------------------------------
// Raw range source for dedup artifacts
// ---------------------------------------------------------------------------

export async function openArchiveRawRangeSource(
  handle: ArchiveContentHandle,
  options: { signal?: AbortSignal; cacheRoot?: string | null } = {}
): Promise<RawRangeSource> {
  if (handle.kind !== 'dedup') {
    throw new Error('Raw range access requires a deduplicated artifact');
  }
  const source = handle.source;
  const cacheOptions: RawSizesCacheOptions = { root: options.cacheRoot };
  let rawSizes = await readRawSizesCache(source.manifestSha256, cacheOptions);
  if (!rawSizes || rawSizes.length !== source.manifest.chunkCount) {
    rawSizes = null;
  }
  let reader: RawRangeReader | null = null;
  if (rawSizes) {
    try {
      reader = source.createRawRangeReader(rawSizes);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      reader = null;
    }
  }
  if (!reader) {
    const collected = await collectRawSizesSequentially(source, options.signal);
    if (collected.length !== source.manifest.chunkCount) {
      throw new Error(
        `Could not determine raw sizes for ${source.manifest.chunkCount} chunks of ${source.archiveName}`
      );
    }
    await writeRawSizesCache(source.manifestSha256, collected, cacheOptions).catch(() => false);
    reader = source.createRawRangeReader(collected);
  }
  return {
    size: reader.size,
    read: (offset, length, signal) => reader!.read(offset, length, { signal }),
    readBuffer: (offset, length, signal) => reader!.readBuffer(offset, length, { signal }),
    close: async () => {
      await source.dispose().catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Selection planning + filtered tar preparation
// ---------------------------------------------------------------------------

export type SelectionStageMode = 'path' | 'volume';

export type SelectionStageResult = {
  /** Temporary .tar.gz holding only the selected members (root stripped). */
  tarGzPath: string;
  /** Temp directory containing tarGzPath (remove recursively). */
  tempDir: string;
  files: number;
  directories: number;
  symlinks: number;
  bytes: number;
  warnings: string[];
  /** Entry paths that were restored as regular files (materialized hard links). */
  materializedHardlinks: string[];
};

export type StageSelectionParams = {
  historyId: string;
  artifactPath: string;
  artifactSha256: string | null;
  sourceType: 'path' | 'docker_volume';
  candidateRootName: string | null;
  includePaths: string[];
  mode: SelectionStageMode;
  signal?: AbortSignal;
  cacheRoot?: string | null;
  /** Parent directory for the prepared .tar.gz (defaults to os.tmpdir()). */
  tempRoot?: string;
};

export function archiveEntryTypeForApi(
  entry: Pick<ArchiveIndexEntry, 'type'>
): 'file' | 'dir' | 'symlink' {
  if (entry.type === 'dir') return 'dir';
  if (entry.type === 'symlink') return 'symlink';
  return 'file';
}

function archiveEntryTypeForIndex(header: ParsedTarHeader): ArchiveIndexEntry['type'] {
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
              : 'special';
  }
}

type SelectionCounters = {
  files: number;
  directories: number;
  symlinks: number;
  bytes: number;
  warnings: string[];
  materializedHardlinks: string[];
};

function newSelectionCounters(): SelectionCounters {
  return {
    files: 0,
    directories: 0,
    symlinks: 0,
    bytes: 0,
    warnings: [],
    materializedHardlinks: [],
  };
}

function entryKey(entry: ArchiveIndexEntry): string {
  return archiveEntryPathBytes(entry).toString('latin1');
}

function bytesKey(bytes: Buffer): string {
  return bytes.toString('latin1');
}

function memberPadding(size: number): number {
  return (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
}

function assertSafeEntryOffsets(entry: ArchiveIndexEntry): void {
  if (
    !Number.isSafeInteger(entry.tarStart) ||
    !Number.isSafeInteger(entry.dataStart) ||
    !Number.isSafeInteger(entry.size) ||
    entry.tarStart < 0 ||
    entry.dataStart < entry.tarStart ||
    entry.size < 0
  ) {
    throw new Error(`Invalid archive index offsets for ${JSON.stringify(entry.path)}`);
  }
}

function headerRange(entry: ArchiveIndexEntry): { offset: number; length: number } {
  assertSafeEntryOffsets(entry);
  return { offset: entry.tarStart, length: entry.dataStart - entry.tarStart };
}

function fullMemberRange(entry: ArchiveIndexEntry): { offset: number; length: number } {
  assertSafeEntryOffsets(entry);
  const length = entry.dataStart - entry.tarStart + entry.size;
  if (!Number.isSafeInteger(length)) {
    throw new Error(`Archive member ${JSON.stringify(entry.path)} range overflows`);
  }
  return { offset: entry.tarStart, length };
}

function hardlinkTargetCandidates(
  entry: ArchiveIndexEntry,
  candidateRootName: string | null
): Buffer[] {
  const raw = normalizeArchivePathBytes(archiveEntryLinkTargetBytes(entry));
  if (raw.length === 0) return [];
  const candidates: Buffer[] = [];
  const candidate = candidateRootName?.trim();
  if (candidate) {
    const prefix = Buffer.from(`${candidate}/`, 'utf8');
    if (raw.length > prefix.length && raw.subarray(0, prefix.length).equals(prefix)) {
      candidates.push(raw.subarray(prefix.length));
    }
  }
  candidates.push(raw);
  return candidates;
}

type HardlinkPlanItem = {
  entry: ArchiveIndexEntry;
  target: ArchiveIndexEntry;
  materialize: boolean;
};

type ArchiveSelectionPlan = {
  hardlinks: Map<string, HardlinkPlanItem>;
  materializeTargets: Map<string, ArchiveIndexEntry>;
};

async function planArchiveSelection(
  params: Pick<
    BuildIndexParams,
    'historyId' | 'artifactPath' | 'artifactSha256' | 'candidateRootName' | 'cacheRoot' | 'signal'
  >,
  selection: readonly string[]
): Promise<ArchiveSelectionPlan> {
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  const selectedHardlinks: ArchiveIndexEntry[] = [];
  const candidateKeys = new Set<string>();
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    params.signal?.throwIfAborted();
    if (!isPathSelected(entry.path, selection)) continue;
    if (entry.type !== 'hardlink') continue;
    selectedHardlinks.push(entry);
    for (const candidate of hardlinkTargetCandidates(entry, params.candidateRootName)) {
      candidateKeys.add(bytesKey(candidate));
    }
  }
  const targetsByKey = new Map<string, ArchiveIndexEntry>();
  if (candidateKeys.size > 0) {
    for await (const entry of scanArchiveIndex(params.historyId, expected, {
      root: params.cacheRoot,
    })) {
      params.signal?.throwIfAborted();
      const key = entryKey(entry);
      if (candidateKeys.has(key) && !targetsByKey.has(key)) targetsByKey.set(key, entry);
    }
  }
  const hardlinks = new Map<string, HardlinkPlanItem>();
  const materializeTargets = new Map<string, ArchiveIndexEntry>();
  for (const entry of selectedHardlinks) {
    let target: ArchiveIndexEntry | null = null;
    for (const candidate of hardlinkTargetCandidates(entry, params.candidateRootName)) {
      const found = targetsByKey.get(bytesKey(candidate));
      if (found) {
        target = found;
        break;
      }
    }
    if (!target || target.type !== 'file') {
      const rawTarget = archiveEntryLinkTargetBytes(entry).toString('utf8');
      throw new Error(
        `Cannot restore hard link ${entry.path}: target ${rawTarget} is not a regular file in the backup`
      );
    }
    const materialize = !isPathSelected(target.path, selection) || target.tarStart > entry.tarStart;
    hardlinks.set(entryKey(entry), { entry, target, materialize });
    if (materialize) materializeTargets.set(entryKey(target), target);
  }
  return { hardlinks, materializeTargets };
}

/**
 * Chunk positions needed to prepare the selected entries' filtered tar: the
 * raw header + data range of every selected member and of hard-link targets
 * whose header/data must be re-emitted.
 */
export async function collectNeededChunkIndicesForSelection(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'candidateRootName' | 'cacheRoot' | 'signal'>,
  selection: readonly string[],
  rawSizes: Uint32Array | readonly number[]
): Promise<number[]> {
  const plan = await planArchiveSelection(params, selection);
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  const ranges: Array<{ offset: number; length: number }> = [];
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    params.signal?.throwIfAborted();
    if (!isPathSelected(entry.path, selection)) continue;
    if (entry.type === 'hardlink') {
      const item = plan.hardlinks.get(entryKey(entry));
      if (item) ranges.push(fullMemberRange(item.target));
      continue;
    }
    if (entry.type === 'file') ranges.push(fullMemberRange(entry));
    else if (entry.type === 'dir' || entry.type === 'symlink') ranges.push(headerRange(entry));
  }
  return computeNeededChunkIndicesForRanges(rawSizes, ranges);
}

async function openRawArchiveMember(
  rawSource: RawRangeSource,
  entry: ArchiveIndexEntry,
  options: { headerOnly: boolean; signal?: AbortSignal }
): Promise<{
  header: ParsedTarHeader;
  data: AsyncIterable<Buffer>;
  close: () => Promise<void>;
}> {
  assertSafeEntryOffsets(entry);
  const headerLength = entry.dataStart - entry.tarStart;
  const length = options.headerOnly ? headerLength : headerLength + entry.size;
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new Error(`Invalid raw range for archive member ${JSON.stringify(entry.path)}`);
  }
  const source = rawSource.read(entry.tarStart, length, options.signal);
  const iterator = tarMembers(source)[Symbol.asyncIterator]();
  let first: IteratorResult<{ header: ParsedTarHeader; data: AsyncIterable<Buffer>; tarStart: number; dataStart: number }>;
  try {
    first = await iterator.next();
  } catch (error) {
    await iterator.return?.().catch(() => {});
    source.destroy();
    throw error;
  }
  if (first.done) {
    await iterator.return?.().catch(() => {});
    source.destroy();
    throw new Error(`Archive member ${JSON.stringify(entry.path)} is missing from the artifact`);
  }
  let closed = false;
  return {
    header: first.value.header,
    data: first.value.data,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await iterator.return?.();
      } catch {
        // already closed
      }
      source.destroy();
    },
  };
}

/**
 * Validate that every requested path exists in the index (a directory matches
 * when any entry is at or below it). Streams the index; O(1) memory in the
 * number of entries.
 */
export async function validateArchiveSelection(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'cacheRoot'>,
  selection: readonly string[]
): Promise<void> {
  const wanted = new Set(selection);
  const satisfied = new Set<string>();
  const rootWanted = wanted.has('');
  let anyEntry = false;
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    anyEntry = true;
    if (rootWanted) satisfied.add('');
    for (const sel of wanted) {
      if (sel === '') continue;
      if (entry.path === sel || entry.path.startsWith(`${sel}/`)) {
        satisfied.add(sel);
      }
    }
    if (satisfied.size === wanted.size) break;
  }
  if (rootWanted && !anyEntry) satisfied.add('');
  const missing = [...wanted].filter((sel) => !satisfied.has(sel));
  if (missing.length > 0) {
    throw restoreRequestError(
      `Path${missing.length > 1 ? 's' : ''} not found in backup: ${missing
        .slice(0, 5)
        .map((p) => (p === '' ? '/' : p))
        .join(', ')}${missing.length > 5 ? ` (+${missing.length - 5} more)` : ''}`,
      'invalid-request'
    );
  }
}

const MAX_SELECTION_WARNINGS = 20;

function addWarning(counters: { warnings: string[] }, line: string): void {
  const { warnings } = counters;
  if (warnings.length < MAX_SELECTION_WARNINGS) warnings.push(line);
  else if (warnings.length === MAX_SELECTION_WARNINGS) warnings.push('… (further warnings omitted)');
}

function validateSelectionSymlink(
  relPath: string,
  targetBytes: Buffer,
  mode: SelectionStageMode
): { ok: boolean; target: string; reason?: string } {
  if (targetBytes.includes(0)) {
    throw new Error(`Unsafe tar symlink "${relPath}": target contains NUL`);
  }
  const target = targetBytes.toString('utf8');
  if (targetBytes.length === 0) {
    throw new Error(`Unsafe tar symlink "${relPath}": target is missing`);
  }
  // The container that uses the volume resolves its links, so any target is
  // kept; no member may pass through one (assertNotThroughSymlink).
  if (mode === 'volume') return { ok: true, target };
  if (target.startsWith('/')) return { ok: false, target, reason: 'absolute target' };
  const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), target));
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { ok: false, target, reason: 'points outside the backup' };
  }
  return { ok: true, target };
}

function assertNotThroughSymlink(
  relBytes: Buffer,
  symlinkKeys: ReadonlySet<string>,
  relPath: string
): void {
  if (symlinkKeys.size === 0) return;
  const segments = relBytes.toString('latin1').split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i).join('/');
    if (symlinkKeys.has(prefix)) {
      throw new Error(
        `Unsafe archive member "${relPath}": path goes through a symlink`
      );
    }
  }
}

async function writeSelectionTarGz(options: {
  tempRoot?: string;
  signal?: AbortSignal;
  counters: SelectionCounters;
  generate: (tempDir: string) => AsyncGenerator<Buffer, void, void>;
}): Promise<SelectionStageResult> {
  const base = options.tempRoot ?? os.tmpdir();
  const tempDir = await fs.mkdtemp(path.join(base, 'lazybackup-selection-'));
  await fs.chmod(tempDir, 0o700).catch(() => {});
  const tarGzPath = path.join(tempDir, 'selection.tar.gz');
  try {
    await pipeline(
      Readable.from(options.generate(tempDir), { objectMode: false }),
      createGzip({ level: 1 }),
      createWriteStream(tarGzPath, { mode: 0o600 }),
      ...(options.signal ? [{ signal: options.signal }] : [])
    );
    options.signal?.throwIfAborted();
    await fs.chmod(tarGzPath, 0o600).catch(() => {});
    return {
      tarGzPath,
      tempDir,
      files: options.counters.files,
      directories: options.counters.directories,
      symlinks: options.counters.symlinks,
      bytes: options.counters.bytes,
      warnings: [...options.counters.warnings],
      materializedHardlinks: [...options.counters.materializedHardlinks],
    };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function* generateDedupFilteredTar(
  params: StageSelectionParams & { rawSource: RawRangeSource },
  plan: ArchiveSelectionPlan,
  counters: SelectionCounters
): AsyncGenerator<Buffer, void, void> {
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  const signal = params.signal;
  const symlinkKeys = new Set<string>();
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    signal?.throwIfAborted();
    if (!isPathSelected(entry.path, params.includePaths)) continue;
    const relBytes = archiveEntryPathBytes(entry);
    assertNotThroughSymlink(relBytes, symlinkKeys, entry.path);
    if (entry.type === 'hardlink') {
      const item = plan.hardlinks.get(entryKey(entry));
      if (!item) {
        throw new Error(`Cannot restore hard link ${entry.path}: target is not available`);
      }
      const targetBytes = archiveEntryPathBytes(item.target);
      const member = await openRawArchiveMember(params.rawSource, item.target, {
        headerOnly: !item.materialize,
        signal,
      });
      try {
        if (item.materialize) {
          if (member.header.size !== item.target.size) {
            throw new Error(
              `Archive member ${JSON.stringify(item.target.path)} does not match its index size`
            );
          }
          for (const block of buildPathRestoreMemberBlocks({
            kind: 'file',
            relBytes,
            header: member.header,
          })) {
            yield block;
          }
          let written = 0;
          for await (const chunk of member.data) {
            signal?.throwIfAborted();
            const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (piece.length === 0) continue;
            const take = Math.min(piece.length, item.target.size - written);
            if (take > 0) {
              yield piece.subarray(0, take);
              written += take;
            }
            if (written >= item.target.size) break;
          }
          if (written !== item.target.size) {
            throw new Error(
              `Archive data for ${item.target.path} is shorter than its index size (${written}/${item.target.size})`
            );
          }
          const pad = memberPadding(item.target.size);
          if (pad > 0) yield Buffer.alloc(pad);
          counters.files += 1;
          counters.bytes += item.target.size;
          counters.materializedHardlinks.push(entry.path);
        } else {
          for (const block of buildPathRestoreMemberBlocks({
            kind: 'hardlink',
            relBytes,
            header: member.header,
            linkBytes: targetBytes,
          })) {
            yield block;
          }
        }
      } finally {
        await member.close();
      }
      continue;
    }
    if (entry.type === 'symlink') {
      const validation = validateSelectionSymlink(
        entry.path,
        archiveEntryLinkTargetBytes(entry),
        params.mode
      );
      if (!validation.ok) {
        addWarning(
          counters,
          `Skipping symlink ${entry.path} -> ${validation.target} (${validation.reason})`
        );
        continue;
      }
      const member = await openRawArchiveMember(params.rawSource, entry, {
        headerOnly: true,
        signal,
      });
      try {
        for (const block of buildPathRestoreMemberBlocks({
          kind: 'symlink',
          relBytes,
          header: member.header,
          linkBytes: member.header.linknameBytes,
        })) {
          yield block;
        }
        symlinkKeys.add(bytesKey(relBytes));
        counters.symlinks += 1;
      } finally {
        await member.close();
      }
      continue;
    }
    if (entry.type === 'dir') {
      const member = await openRawArchiveMember(params.rawSource, entry, {
        headerOnly: true,
        signal,
      });
      try {
        for (const block of buildPathRestoreMemberBlocks({
          kind: 'dir',
          relBytes,
          header: member.header,
        })) {
          yield block;
        }
        counters.directories += 1;
      } finally {
        await member.close();
      }
      continue;
    }
    if (entry.type !== 'file') {
      throw new Error(
        `Cannot restore ${entry.path}: unsupported archive member type "${entry.type}"`
      );
    }
    const member = await openRawArchiveMember(params.rawSource, entry, {
      headerOnly: false,
      signal,
    });
    try {
      if (member.header.size !== entry.size) {
        throw new Error(
          `Archive member ${JSON.stringify(entry.path)} does not match its index size`
        );
      }
      for (const block of buildPathRestoreMemberBlocks({
        kind: 'file',
        relBytes,
        header: member.header,
      })) {
        yield block;
      }
      let written = 0;
      for await (const chunk of member.data) {
        signal?.throwIfAborted();
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (piece.length === 0) continue;
        const take = Math.min(piece.length, entry.size - written);
        if (take > 0) {
          yield piece.subarray(0, take);
          written += take;
        }
        if (written >= entry.size) break;
      }
      if (written !== entry.size) {
        throw new Error(
          `Archive data for ${entry.path} is shorter than its index size (${written}/${entry.size})`
        );
      }
      const pad = memberPadding(entry.size);
      if (pad > 0) yield Buffer.alloc(pad);
      counters.files += 1;
      counters.bytes += entry.size;
    } finally {
      await member.close();
    }
  }
  yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
}

/** Prepare the filtered tar.gz from a dedup artifact using random-access raw ranges. */
export async function stageArchiveSelectionFromRawRanges(
  params: StageSelectionParams & { rawSource: RawRangeSource }
): Promise<SelectionStageResult> {
  await validateArchiveSelection(params, params.includePaths);
  const plan = await planArchiveSelection(params, params.includePaths);
  const counters = newSelectionCounters();
  return writeSelectionTarGz({
    tempRoot: params.tempRoot,
    signal: params.signal,
    counters,
    generate: (tempDir) =>
      generateDedupFilteredTar(
        { ...params, rawSource: params.rawSource, tempRoot: tempDir },
        plan,
        counters
      ),
  });
}

type SpoolState = {
  filePath: string;
  handle: fs.FileHandle;
  header: ParsedTarHeader | null;
  written: number;
};

async function writeSpoolBytes(spool: SpoolState, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await spool.handle.write(
      bytes,
      offset,
      bytes.length - offset
    );
    offset += bytesWritten;
  }
  spool.written += bytes.length;
}

/**
 * Prepare the filtered tar.gz from a plaintext .tar.gz file with one filtered
 * sequential pass (hard-link targets outside the selection are spooled).
 */
export async function stageArchiveSelectionSequential(
  handle: ArchiveContentHandle,
  params: StageSelectionParams
): Promise<SelectionStageResult> {
  if (handle.kind !== 'file') {
    throw new Error('Sequential staging requires a plaintext archive file');
  }
  await validateArchiveSelection(params, params.includePaths);
  const plan = await planArchiveSelection(params, params.includePaths);
  const counters = newSelectionCounters();
  return writeSelectionTarGz({
    tempRoot: params.tempRoot,
    signal: params.signal,
    counters,
    generate: async function* (tempDir): AsyncGenerator<Buffer, void, void> {
      const signal = params.signal;
      const mapper = createArchivePathMapper(params.candidateRootName);
      const pass = openGunzipPass(createReadStream(handle.localPath), signal);
      let endReason: 'marker' | 'eof' | null = null;
      const pending: Array<{
        relPath: string;
        relBytes: Buffer;
        targetKey: string;
        item: HardlinkPlanItem;
      }> = [];
      const spools = new Map<string, SpoolState>();
      const symlinkKeys = new Set<string>();
      const ensureSpool = async (key: string): Promise<SpoolState> => {
        let spool = spools.get(key);
        if (!spool) {
          const filePath = path.join(tempDir, `spool-${spools.size}.bin`);
          const fileHandle = await fs.open(filePath, 'w', 0o600);
          spool = { filePath, handle: fileHandle, header: null, written: 0 };
          spools.set(key, spool);
        }
        return spool;
      };
      try {
        for await (const member of tarMembers(pass.iterable, {
          onEnd: (reason) => {
            endReason = reason;
          },
        })) {
          signal?.throwIfAborted();
          const header = member.header;
          const mapped = mapper(header);
          if (!mapped) continue;
          const relPath = mapped.path;
          const relBytes = mapped.bytes;
          const key = bytesKey(relBytes);
          const selected = isPathSelected(relPath, params.includePaths);
          const plannedTarget = plan.materializeTargets.get(key);
          const type = archiveEntryTypeForIndex(header);
          if (selected) assertNotThroughSymlink(relBytes, symlinkKeys, relPath);
          if (!selected && !(plannedTarget && type === 'file')) continue;
          if (type === 'file') {
            if (header.size < 0 || !Number.isSafeInteger(header.size)) {
              throw new Error(`Invalid archive member size for ${relPath}`);
            }
            const existingSpool = spools.get(key);
            const shouldSpool = Boolean(plannedTarget) && !existingSpool?.header;
            if (selected) {
              for (const block of buildPathRestoreMemberBlocks({
                kind: 'file',
                relBytes,
                header,
              })) {
                yield block;
              }
              let written = 0;
              const spool = shouldSpool ? await ensureSpool(key) : null;
              for await (const chunk of member.data) {
                signal?.throwIfAborted();
                const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (piece.length === 0) continue;
                const take = Math.min(piece.length, header.size - written);
                if (take > 0) {
                  const slice = piece.subarray(0, take);
                  if (spool) await writeSpoolBytes(spool, slice);
                  yield slice;
                  written += take;
                }
                if (written >= header.size) break;
              }
              if (written !== header.size) {
                throw new Error(
                  `Archive data for ${relPath} is shorter than its header size (${written}/${header.size})`
                );
              }
              if (spool) {
                spool.header = header;
                spool.written = written;
              }
              const pad = memberPadding(header.size);
              if (pad > 0) yield Buffer.alloc(pad);
              counters.files += 1;
              counters.bytes += header.size;
            } else if (plannedTarget) {
              const spool = await ensureSpool(key);
              let written = 0;
              for await (const chunk of member.data) {
                signal?.throwIfAborted();
                const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (piece.length === 0) continue;
                const take = Math.min(piece.length, header.size - written);
                if (take > 0) {
                  await writeSpoolBytes(spool, piece.subarray(0, take));
                  written += take;
                }
                if (written >= header.size) break;
              }
              if (written !== header.size) {
                throw new Error(
                  `Archive data for ${relPath} is shorter than its header size (${written}/${header.size})`
                );
              }
              spool.header = header;
              spool.written = written;
            }
            continue;
          }
          if (!selected) continue;
          if (type === 'dir') {
            for (const block of buildPathRestoreMemberBlocks({
              kind: 'dir',
              relBytes,
              header,
            })) {
              yield block;
            }
            counters.directories += 1;
            continue;
          }
          if (type === 'symlink') {
            const validation = validateSelectionSymlink(
              relPath,
              header.linknameBytes,
              params.mode
            );
            if (!validation.ok) {
              addWarning(
                counters,
                `Skipping symlink ${relPath} -> ${validation.target} (${validation.reason})`
              );
              continue;
            }
            for (const block of buildPathRestoreMemberBlocks({
              kind: 'symlink',
              relBytes,
              header,
              linkBytes: header.linknameBytes,
            })) {
              yield block;
            }
            symlinkKeys.add(key);
            counters.symlinks += 1;
            continue;
          }
          if (type === 'hardlink') {
            const item = plan.hardlinks.get(key);
            if (!item) {
              throw new Error(`Cannot restore hard link ${relPath}: target is not available`);
            }
            if (item.materialize) {
              pending.push({
                relPath,
                relBytes,
                targetKey: entryKey(item.target),
                item,
              });
              continue;
            }
            for (const block of buildPathRestoreMemberBlocks({
              kind: 'hardlink',
              relBytes,
              header,
              linkBytes: archiveEntryPathBytes(item.target),
            })) {
              yield block;
            }
            continue;
          }
          throw new Error(
            `Cannot restore ${relPath}: unsupported archive member type "${type}"`
          );
        }
        if (endReason !== 'marker') {
          throw new Error('Archive stream ended without its end-of-archive marker (truncated?)');
        }
        await pass.drain();
        for (const item of pending) {
          signal?.throwIfAborted();
          const spool = spools.get(item.targetKey);
          if (!spool || !spool.header) {
            throw new Error(
              `Cannot restore hard link ${item.relPath}: target ${item.item.target.path} is not available in the archive`
            );
          }
          const header = spool.header;
          for (const block of buildPathRestoreMemberBlocks({
            kind: 'file',
            relBytes: item.relBytes,
            header,
          })) {
            yield block;
          }
          let written = 0;
          for await (const chunk of createReadStream(spool.filePath)) {
            signal?.throwIfAborted();
            written += chunk.length;
            yield chunk;
          }
          if (written !== header.size) {
            throw new Error(
              `Archive data for hard-link target ${item.item.target.path} is short (${written}/${header.size})`
            );
          }
          const pad = memberPadding(header.size);
          if (pad > 0) yield Buffer.alloc(pad);
          counters.files += 1;
          counters.bytes += header.size;
          counters.materializedHardlinks.push(item.relPath);
        }
        yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
      } finally {
        for (const spool of spools.values()) {
          await spool.handle.close().catch(() => {});
        }
        pass.destroy();
      }
    },
  });
}

/** Ensure the index then prepare the filtered .tar.gz of the selected entries. */
export async function stageArchiveSelectionWithHandle(
  params: BuildIndexParams,
  openHandle: OpenArchiveHandle,
  includePaths: string[],
  mode: SelectionStageMode
): Promise<SelectionStageResult> {
  await ensureArchiveIndexWithHandle(params, openHandle);
  await validateArchiveSelection(params, includePaths);
  let neededChunkIndices: number[] | undefined;
  if (params.artifactSha256) {
    const cached = await readRawSizesCache(params.artifactSha256, {
      root: params.cacheRoot,
    });
    if (cached) {
      try {
        const needed = await collectNeededChunkIndicesForSelection(
          params,
          includePaths,
          cached
        );
        if (needed.length > 0) neededChunkIndices = needed;
      } catch {
        // Index/binding issue: fall back to the full plan.
      }
    }
  }
  const handle = await openHandle(
    params.signal,
    neededChunkIndices ? { neededChunkIndices } : undefined
  );
  try {
    if (handle.kind === 'dedup') {
      const raw = await openArchiveRawRangeSource(handle, {
        signal: params.signal,
        cacheRoot: params.cacheRoot,
      });
      try {
        return await stageArchiveSelectionFromRawRanges({
          ...params,
          candidateRootName: params.candidateRootName,
          includePaths,
          mode,
          rawSource: raw,
        });
      } finally {
        await raw.close().catch(() => {});
      }
    }
    return await stageArchiveSelectionSequential(handle, {
      ...params,
      candidateRootName: params.candidateRootName,
      includePaths,
      mode,
    });
  } finally {
    await handle.cleanup().catch(() => {});
  }
}

/** Stream one regular member's bytes out of a prepared filtered .tar.gz. */
export function openPreparedArchiveMemberStream(
  tarGzPath: string,
  expectedPathBytes: Buffer,
  options: { signal?: AbortSignal } = {}
): Readable {
  const source = createReadStream(tarGzPath);
  const pass = openGunzipPass(source, options.signal);
  const signal = options.signal;
  const generate = async function* (): AsyncGenerator<Buffer, void, void> {
    let found = false;
    try {
      for await (const member of tarMembers(pass.iterable)) {
        signal?.throwIfAborted();
        const nameBytes = normalizeArchivePathBytes(member.header.nameBytes);
        if (!nameBytes.equals(expectedPathBytes)) continue;
        found = true;
        for await (const chunk of member.data) {
          signal?.throwIfAborted();
          yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        }
        return;
      }
      if (!found) {
        throw new Error('Selected archive member was not found in the prepared archive');
      }
    } finally {
      pass.destroy();
    }
  };
  return Readable.from(generate(), { objectMode: false });
}

/**
 * Stream a tar.gz of selected archive entries directly from the index (exact
 * raw names/link targets) using caller-supplied data streams for file bodies.
 * Hard links are emitted as regular files with their target's content.
 */
export async function createArchiveSelectionTarGzStream(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'cacheRoot' | 'signal'> & {
    candidateRootName?: string | null;
  },
  selection: readonly string[],
  readData: (
    entry: ArchiveIndexEntry
  ) => Promise<{ stream: Readable; size: number }>
): Promise<Readable> {
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  const signal = params.signal;
  const findEntry = async (targetPath: string): Promise<ArchiveIndexEntry | null> => {
    for await (const entry of scanArchiveIndex(params.historyId, expected, {
      root: params.cacheRoot,
    })) {
      signal?.throwIfAborted();
      if (entry.path === targetPath) return entry;
    }
    return null;
  };
  const generator = async function* (): AsyncGenerator<Buffer, void, void> {
    const padding = (size: number): Buffer | null => {
      const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      return pad > 0 ? Buffer.alloc(pad) : null;
    };
    for await (const entry of scanArchiveIndex(params.historyId, expected, {
      root: params.cacheRoot,
    })) {
      signal?.throwIfAborted();
      if (entry.path === '' || !isPathSelected(entry.path, selection)) continue;
      const nameBytes = archiveEntryPathBytes(entry);
      if (entry.type === 'dir') {
        for (const block of buildRawTarHeaderBlocks({
          nameBytes,
          typeflag: '5',
          linkBytes: null,
          size: 0,
          mode: entry.mode,
          uid: 0,
          gid: 0,
          mtime: entry.mtime,
          uname: '',
          gname: '',
        })) {
          yield block;
        }
        continue;
      }
      if (entry.type === 'symlink') {
        const validation = validateSelectionSymlink(
          entry.path,
          archiveEntryLinkTargetBytes(entry),
          'path'
        );
        if (!validation.ok) continue;
        for (const block of buildRawTarHeaderBlocks({
          nameBytes,
          typeflag: '2',
          linkBytes: archiveEntryLinkTargetBytes(entry),
          size: 0,
          mode: entry.mode,
          uid: 0,
          gid: 0,
          mtime: entry.mtime,
          uname: '',
          gname: '',
        })) {
          yield block;
        }
        continue;
      }
      if (entry.type === 'hardlink') {
        let target: ArchiveIndexEntry | null = null;
        for (const candidate of hardlinkTargetCandidates(entry, params.candidateRootName ?? null)) {
          target = await findEntry(candidate.toString('utf8'));
          if (target) break;
        }
        if (!target || target.type !== 'file') continue;
        for (const block of buildRawTarHeaderBlocks({
          nameBytes,
          typeflag: '0',
          linkBytes: null,
          size: target.size,
          mode: target.mode,
          uid: 0,
          gid: 0,
          mtime: target.mtime,
          uname: '',
          gname: '',
        })) {
          yield block;
        }
        if (target.size > 0) {
          const data = await readData(target);
          let written = 0;
          for await (const chunk of data.stream) {
            signal?.throwIfAborted();
            const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const take = Math.min(piece.length, target.size - written);
            if (take > 0) {
              yield piece.subarray(0, take);
              written += take;
            }
            if (written >= target.size) break;
          }
          if (written !== target.size) {
            throw new Error(
              `Archive data for ${target.path} is shorter than its index size (${written}/${target.size})`
            );
          }
        }
        const pad = padding(target.size);
        if (pad) yield pad;
        continue;
      }
      if (entry.type !== 'file') continue;
      for (const block of buildRawTarHeaderBlocks({
        nameBytes,
        typeflag: '0',
        linkBytes: null,
        size: entry.size,
        mode: entry.mode,
        uid: 0,
        gid: 0,
        mtime: entry.mtime,
        uname: '',
        gname: '',
      })) {
        yield block;
      }
      if (entry.size > 0) {
        const data = await readData(entry);
        let written = 0;
        for await (const chunk of data.stream) {
          signal?.throwIfAborted();
          const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const take = Math.min(piece.length, entry.size - written);
          if (take > 0) {
            yield piece.subarray(0, take);
            written += take;
          }
          if (written >= entry.size) break;
        }
        if (written !== entry.size) {
          throw new Error(
            `Archive data for ${entry.path} is shorter than its index size (${written}/${entry.size})`
          );
        }
      }
      const pad = padding(entry.size);
      if (pad) yield pad;
    }
    yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
  };
  const gzip = createGzip();
  void pipeline(Readable.from(generator()), gzip).catch((error: unknown) => {
    if (!gzip.destroyed) {
      gzip.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return gzip;
}

/** Exposed for callers that need the raw entry range end (data + padding). */
export function archiveEntryEndOffset(entry: ArchiveIndexEntry): number {
  return archiveEntryEnd(entry);
}

/** Exposed path bytes helper for tree/archive callers. */
export function entryRawPath(entry: ArchiveIndexEntry): Buffer {
  return archiveEntryPathBytes(entry);
}

/** A tar header block's size, exported for range validators/tests. */
export const ARCHIVE_TAR_BLOCK_SIZE = TAR_BLOCK_SIZE;

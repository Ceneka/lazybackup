/**
 * Shared low-level archive content helpers for selective restore, browsing
 * and downloads:
 *  - selection path normalization/matching
 *  - opening a random-access raw range source for deduplicated artifacts
 *    (using the local raw-size cache, rebuilding it sequentially when missing)
 *  - building the archive index from an already-opened artifact
 *  - staging selected archive entries into a temporary tree (dedup raw-range
 *    reads or a single filtered sequential pass for non-dedup archives)
 *  - packing a staged tree into a tar.gz file for Docker volume restores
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
import { confineRelativePath } from './local-paths';
import { restoreRequestError } from './restore-errors';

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

/** Normalize one relative selection path; rejects absolute paths, `..`, NUL and `\\`. */
export function normalizeSelectionPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw restoreRequestError('Selection paths must be strings', 'invalid-request');
  }
  if (raw.includes('\0')) {
    throw restoreRequestError('Selection path contains a NUL byte', 'invalid-request');
  }
  if (raw.includes('\\')) {
    throw restoreRequestError(
      `Selection path contains a backslash: ${JSON.stringify(raw)}`,
      'invalid-request'
    );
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

/**
 * Chunk positions needed to read the selected entries' file data (and hard-link
 * targets outside the selection) from a deduplicated artifact.
 */
export async function collectNeededChunkIndicesForSelection(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'cacheRoot' | 'signal'>,
  selection: readonly string[],
  rawSizes: Uint32Array | readonly number[]
): Promise<number[]> {
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  const hardlinkTargets = new Set<string>();
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    params.signal?.throwIfAborted();
    if (entry.type !== 'hardlink' || !isPathSelected(entry.path, selection)) continue;
    hardlinkTargets.add(
      normalizeArchivePathBytes(archiveEntryLinkTargetBytes(entry)).toString('utf8')
    );
  }
  const ranges: Array<{ offset: number; length: number }> = [];
  for await (const entry of scanArchiveIndex(params.historyId, expected, {
    root: params.cacheRoot,
  })) {
    params.signal?.throwIfAborted();
    const selected = isPathSelected(entry.path, selection);
    if (entry.type === 'file' && (selected || hardlinkTargets.has(entry.path))) {
      ranges.push({ offset: entry.dataStart, length: entry.size });
    }
  }
  return computeNeededChunkIndicesForRanges(rawSizes, ranges);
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

/** Ensure the index then stage the selected entries into a temp tree. */
export async function stageArchiveSelectionWithHandle(
  params: BuildIndexParams,
  openHandle: OpenArchiveHandle,
  includePaths: string[],
  mode: SelectionStageMode
): Promise<SelectionStageResult> {
  await ensureArchiveIndexWithHandle(params, openHandle);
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
      includePaths,
      mode,
    });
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
// Staging selected archive entries into a temporary tree
// ---------------------------------------------------------------------------

export type SelectionStageMode = 'path' | 'volume';

export type SelectionStageResult = {
  treeDir: string;
  files: number;
  directories: number;
  symlinks: number;
  bytes: number;
  warnings: string[];
  /** Entry paths that were restored as regular files (hard links materialized). */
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
  /** Parent directory for the staged tree (defaults to os.tmpdir()). */
  tempRoot?: string;
};

export function archiveEntryTypeForApi(
  entry: Pick<ArchiveIndexEntry, 'type'>
): 'file' | 'dir' | 'symlink' {
  if (entry.type === 'dir') return 'dir';
  if (entry.type === 'symlink') return 'symlink';
  return 'file';
}

type StagedPath = string | Buffer;

type StageWriter = {
  treeDir: string;
  mode: SelectionStageMode;
  signal?: AbortSignal;
  warnings: string[];
  result: SelectionStageResult;
  symlinkPaths: Set<string>;
  dirModes: Array<{ path: StagedPath; mode: number; mtime: number }>;
  deferredHardlinks: Array<{ path: string; target: string }>;
};

async function ensureTempTree(tempRoot?: string): Promise<string> {
  const base = tempRoot ?? os.tmpdir();
  const dir = await fs.mkdtemp(path.join(base, 'lazybackup-selection-'));
  await fs.chmod(dir, 0o700).catch(() => {});
  return dir;
}

function relativeDest(treeDir: string, relPath: string): string {
  if (!relPath) {
    throw restoreRequestError('Invalid empty entry path', 'not-restorable');
  }
  return confineRelativePath(treeDir, relPath);
}

/** Destination path using exact raw path bytes for non-UTF-8 archive names. */
function relativeDestFor(
  treeDir: string,
  relPath: string,
  relBytes?: Buffer
): StagedPath {
  if (!relBytes) return relativeDest(treeDir, relPath);
  if (relBytes.length === 0 || relBytes.includes(0)) {
    throw restoreRequestError('Invalid empty entry path', 'not-restorable');
  }
  // relBytes is already normalized (no absolute path, no `..`, no `.` segments).
  for (const segment of relBytes.toString('latin1').split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw restoreRequestError('Invalid entry path', 'not-restorable');
    }
  }
  const base = treeDir.endsWith(path.sep) ? treeDir : `${treeDir}${path.sep}`;
  return Buffer.concat([Buffer.from(base, 'utf8'), relBytes]);
}

function parentOfPath(target: StagedPath): StagedPath {
  if (typeof target === 'string') return path.dirname(target);
  const idx = target.lastIndexOf(0x2f);
  return idx > 0 ? target.subarray(0, idx) : target;
}

function rawPathKey(relPath: string, relBytes?: Buffer): string {
  return (relBytes ?? Buffer.from(relPath, 'utf8')).toString('latin1');
}

function rawAncestorKeys(relPath: string, relBytes?: Buffer): string[] {
  const segments = relBytes
    ? relBytes.toString('latin1').split('/')
    : relPath.split('/');
  const keys: string[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    keys.push(segments.slice(0, i).join('/'));
  }
  return keys;
}

async function assertNoSymlinkAncestors(
  treeDir: string,
  relPath: string,
  relBytes?: Buffer
): Promise<void> {
  if (!relBytes) {
    const parts = relPath.split('/');
    let current = treeDir;
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = path.join(current, parts[i]!);
      const st = await fs.lstat(current).catch(() => null);
      if (st?.isSymbolicLink()) {
        throw new Error(
          `Unsafe archive: path ${JSON.stringify(relPath)} goes through symlink ${JSON.stringify(parts.slice(0, i + 1).join('/'))}`
        );
      }
    }
    return;
  }
  const segments = relBytes.toString('latin1').split('/');
  let current: Buffer = Buffer.from(treeDir, 'utf8');
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = Buffer.concat([current, Buffer.from(path.sep), Buffer.from(segments[i]!, 'latin1')]);
    const st = await fs.lstat(current).catch(() => null);
    if (st?.isSymbolicLink()) {
      throw new Error(
        `Unsafe archive: path ${JSON.stringify(relPath)} goes through symlink ${JSON.stringify(segments.slice(0, i + 1).join('/'))}`
      );
    }
  }
}

function validateSymlinkTarget(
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
  if (target.startsWith('/')) {
    if (mode === 'path') return { ok: false, target, reason: 'absolute target' };
    throw new Error(`Unsafe tar symlink "${relPath}": absolute target`);
  }
  const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), target));
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    if (mode === 'path') return { ok: false, target, reason: 'points outside the backup' };
    throw new Error(`Unsafe tar symlink "${relPath}": target "${target}" escapes the backup root`);
  }
  return { ok: true, target };
}

function assertPathThroughSymlink(
  state: StageWriter,
  relPath: string,
  relBytes?: Buffer
): void {
  if (state.symlinkPaths.size === 0) return;
  for (const key of rawAncestorKeys(relPath, relBytes)) {
    if (state.symlinkPaths.has(key)) {
      throw new Error(
        `Unsafe archive member "${relPath}": path goes through a symlink`
      );
    }
  }
}

async function writeStagedDirectory(
  state: StageWriter,
  relPath: string,
  mode: number,
  mtime: number,
  relBytes?: Buffer
): Promise<void> {
  assertPathThroughSymlink(state, relPath, relBytes);
  const dest = relativeDestFor(state.treeDir, relPath, relBytes);
  await assertNoSymlinkAncestors(state.treeDir, relPath, relBytes);
  const existing = await fs.lstat(dest).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink at ${relPath}`);
  }
  if (!existing) {
    await fs.mkdir(dest, { recursive: true, mode: 0o755 });
    state.result.directories += 1;
  }
  state.dirModes.push({ path: dest, mode: mode & 0o7777, mtime });
}

async function writeStagedFile(
  state: StageWriter,
  relPath: string,
  mode: number,
  mtime: number,
  data: AsyncIterable<Buffer> | Buffer,
  size?: number,
  relBytes?: Buffer
): Promise<void> {
  assertPathThroughSymlink(state, relPath, relBytes);
  const dest = relativeDestFor(state.treeDir, relPath, relBytes);
  await assertNoSymlinkAncestors(state.treeDir, relPath, relBytes);
  const existing = await fs.lstat(dest).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink at ${relPath}`);
  }
  if (existing?.isDirectory()) {
    throw new Error(`Cannot restore file ${relPath}: a directory exists at that path`);
  }
  await fs.mkdir(parentOfPath(dest), { recursive: true, mode: 0o755 });
  if (Buffer.isBuffer(data)) {
    await fs.writeFile(dest, data, { mode: 0o600 });
  } else if (typeof dest !== 'string') {
    // Bun's createWriteStream rejects Buffer paths; write through a FileHandle.
    const source = data instanceof Readable ? data : Readable.from(data);
    const handle = await fs.open(dest, 'w', 0o600);
    try {
      for await (const chunk of source) {
        state.signal?.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
          offset += bytesWritten;
        }
      }
    } finally {
      await handle.close().catch(() => {});
    }
  } else {
    const source = data instanceof Readable ? data : Readable.from(data);
    const output = createWriteStream(dest, { mode: 0o600 });
    await pipeline(source, output, ...(state.signal ? [{ signal: state.signal }] : []));
  }
  await fs.chmod(dest, mode & 0o7777).catch(() => {});
  const date = new Date(Math.max(0, mtime) * 1000);
  await fs.utimes(dest, date, date).catch(() => {});
  state.result.files += 1;
  state.result.bytes += size ?? 0;
}

async function writeStagedSymlink(
  state: StageWriter,
  relPath: string,
  mode: number,
  mtime: number,
  targetBytes: Buffer,
  relBytes?: Buffer
): Promise<void> {
  const check = validateSymlinkTarget(relPath, targetBytes, state.mode);
  if (!check.ok) {
    state.result.warnings.push(
      `Skipping symlink ${relPath} -> ${check.target} (${check.reason})`
    );
    return;
  }
  assertPathThroughSymlink(state, relPath, relBytes);
  const dest = relativeDestFor(state.treeDir, relPath, relBytes);
  await assertNoSymlinkAncestors(state.treeDir, relPath, relBytes);
  await fs.mkdir(parentOfPath(dest), { recursive: true, mode: 0o755 });
  const existing = await fs.lstat(dest).catch(() => null);
  if (existing) await fs.rm(dest, { recursive: true, force: true });
  await fs.symlink(check.target, dest);
  const date = new Date(Math.max(0, mtime) * 1000);
  await fs.lutimes(dest, date, date).catch(() => {});
  void mode;
  state.symlinkPaths.add(rawPathKey(relPath, relBytes));
  state.result.symlinks += 1;
}

async function writeStagedHardlink(
  state: StageWriter,
  relPath: string,
  targetPath: string,
  mode: number,
  mtime: number,
  getTargetContent: () => Promise<AsyncIterable<Buffer> | Buffer>
): Promise<void> {
  if (state.deferredHardlinks.length > 0) {
    // Resolve after the main pass when the target may appear later.
  }
  assertPathThroughSymlink(state, relPath);
  const dest = relativeDest(state.treeDir, relPath);
  await assertNoSymlinkAncestors(state.treeDir, relPath);
  await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
  const targetDest = targetPath ? relativeDest(state.treeDir, targetPath) : null;
  const targetStat = targetDest ? await fs.lstat(targetDest).catch(() => null) : null;
  if (targetStat?.isFile() && !targetStat.isSymbolicLink()) {
    await fs.link(targetDest!, dest);
    return;
  }
  // Target not selected (or not extracted yet): restore the content as a regular file.
  const content = await getTargetContent();
  await writeStagedFile(state, relPath, mode, mtime, content);
  state.result.materializedHardlinks.push(relPath);
}

async function finalizeStagedTree(state: StageWriter): Promise<void> {
  // Apply directory metadata after children were written.
  for (const dir of [...state.dirModes].reverse()) {
    const st = await fs.lstat(dir.path).catch(() => null);
    if (!st?.isDirectory()) continue;
    await fs.chmod(dir.path, dir.mode).catch(() => {});
    const date = new Date(Math.max(0, dir.mtime) * 1000);
    await fs.utimes(dir.path, date, date).catch(() => {});
  }
}

function memberIsSelected(relPath: string, selection: readonly string[]): boolean {
  return isPathSelected(relPath, selection);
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

function newStageState(
  treeDir: string,
  mode: SelectionStageMode,
  signal?: AbortSignal
): StageWriter {
  return {
    treeDir,
    mode,
    signal,
    warnings: [],
    symlinkPaths: new Set(),
    dirModes: [],
    deferredHardlinks: [],
    result: {
      treeDir,
      files: 0,
      directories: 0,
      symlinks: 0,
      bytes: 0,
      warnings: [],
      materializedHardlinks: [],
    },
  };
}

function finishStageState(state: StageWriter): SelectionStageResult {
  state.result.warnings = [...state.warnings];
  return state.result;
}

/** Stage selected entries from a dedup artifact using random-access raw ranges. */
export async function stageArchiveSelectionFromRawRanges(
  params: StageSelectionParams & { rawSource: RawRangeSource }
): Promise<SelectionStageResult> {
  const expected = {
    artifactPath: params.artifactPath,
    artifactSha256: params.artifactSha256,
  };
  await validateArchiveSelection(params, params.includePaths);
  const treeDir = await ensureTempTree(params.tempRoot);
  const state = newStageState(treeDir, params.mode, params.signal);
  const rawSource = params.rawSource;
  try {
    // Cache index entries by path lazily for hard-link targets outside the selection.
    const findEntry = async (targetPath: string): Promise<ArchiveIndexEntry | null> => {
      for await (const entry of scanArchiveIndex(params.historyId, expected, {
        root: params.cacheRoot,
      })) {
        if (entry.path === targetPath) return entry;
      }
      return null;
    };
    const deferred: Array<{
      entry: ArchiveIndexEntry;
      targetPath: string;
      targetBytes: Buffer;
    }> = [];
    const writeEntry = async (entry: ArchiveIndexEntry): Promise<void> => {
      params.signal?.throwIfAborted();
      const relPath = entry.path;
      const relBytes = entry.pathB64 ? archiveEntryPathBytes(entry) : undefined;
      if (entry.type === 'dir') {
        await writeStagedDirectory(state, relPath, entry.mode, entry.mtime, relBytes);
        return;
      }
      if (entry.type === 'symlink') {
        const targetBytes = archiveEntryLinkTargetBytes(entry);
        await writeStagedSymlink(
          state,
          relPath,
          entry.mode,
          entry.mtime,
          targetBytes,
          relBytes
        );
        return;
      }
      if (entry.type === 'hardlink') {
        const linkBytes = archiveEntryLinkTargetBytes(entry);
        const targetBytes = normalizeArchivePathBytes(linkBytes);
        const targetPath = targetBytes.toString('utf8');
        const targetSelected = isPathSelected(targetPath, params.includePaths);
        if (targetSelected) {
          deferred.push({ entry, targetPath, targetBytes });
          return;
        }
        const targetEntry = await findEntry(targetPath);
        if (!targetEntry || targetEntry.type !== 'file') {
          throw new Error(
            `Cannot restore hard link ${relPath}: target ${targetPath} is not available in the backup`
          );
        }
        await writeStagedFile(
          state,
          relPath,
          entry.mode,
          entry.mtime,
          rawSource.read(targetEntry.dataStart, targetEntry.size, params.signal),
          targetEntry.size,
          relBytes
        );
        state.result.materializedHardlinks.push(relPath);
        return;
      }
      if (entry.type !== 'file') {
        throw new Error(
          `Cannot restore ${relPath}: unsupported archive member type "${entry.type}"`
        );
      }
      await writeStagedFile(
        state,
        relPath,
        entry.mode,
        entry.mtime,
        rawSource.read(entry.dataStart, entry.size, params.signal),
        entry.size,
        relBytes
      );
    };

    for await (const entry of scanArchiveIndex(params.historyId, expected, {
      root: params.cacheRoot,
    })) {
      params.signal?.throwIfAborted();
      if (!memberIsSelected(entry.path, params.includePaths)) continue;
      if (entry.type === 'hardlink') {
        await writeEntry(entry);
      } else {
        await writeEntry(entry);
      }
    }
    // Resolve hard links whose target was selected (it should now be staged).
    for (const item of deferred) {
      params.signal?.throwIfAborted();
      const targetDest = relativeDestFor(treeDir, item.targetPath, item.targetBytes);
      const targetStat = await fs.lstat(targetDest).catch(() => null);
      const entryBytes = item.entry.pathB64 ? archiveEntryPathBytes(item.entry) : undefined;
      if (targetStat?.isFile() && !targetStat.isSymbolicLink()) {
        const dest = relativeDestFor(treeDir, item.entry.path, entryBytes);
        await assertNoSymlinkAncestors(treeDir, item.entry.path, entryBytes);
        await fs.mkdir(parentOfPath(dest), { recursive: true, mode: 0o755 });
        const existing = await fs.lstat(dest).catch(() => null);
        if (existing) await fs.rm(dest, { recursive: true, force: true });
        await fs.link(targetDest, dest);
      } else {
        // Target selected but missing from the staged tree (e.g. external
        // symlink dropped): restore content if the target file exists.
        const targetEntry = await findEntry(item.targetPath);
        if (!targetEntry || targetEntry.type !== 'file') {
          throw new Error(
            `Cannot restore hard link ${item.entry.path}: target ${item.targetPath} is not available in the backup`
          );
        }
        await writeStagedFile(
          state,
          item.entry.path,
          item.entry.mode,
          item.entry.mtime,
          rawSource.read(targetEntry.dataStart, targetEntry.size, params.signal),
          targetEntry.size,
          entryBytes
        );
        state.result.materializedHardlinks.push(item.entry.path);
      }
    }
    await finalizeStagedTree(state);
    return finishStageState(state);
  } catch (error) {
    await fs.rm(treeDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Stage selected entries from a non-dedup plaintext `.tar.gz` file with one
 * filtered sequential pass (reads the whole archive once, writes only the
 * selected members).
 */
export async function stageArchiveSelectionSequential(
  handle: ArchiveContentHandle,
  params: StageSelectionParams
): Promise<SelectionStageResult> {
  if (handle.kind !== 'file') {
    throw new Error('Sequential staging requires a plaintext archive file');
  }
  await validateArchiveSelection(params, params.includePaths);
  const treeDir = await ensureTempTree(params.tempRoot);
  const state = newStageState(treeDir, params.mode, params.signal);
  const mapper = createArchivePathMapper(params.candidateRootName);
  const pass = openGunzipPass(createReadStream(handle.localPath), params.signal);
  let endReason: 'marker' | 'eof' | null = null;
  const deferred: Array<{
    relPath: string;
    relBytes?: Buffer;
    targetPath: string;
    targetBytes: Buffer;
    mode: number;
    mtime: number;
  }> = [];
  try {
    for await (const member of tarMembers(pass.iterable, {
      onEnd: (reason) => {
        endReason = reason;
      },
    })) {
      params.signal?.throwIfAborted();
      const mapped = mapper(member.header);
      if (!mapped) {
        for await (const _chunk of member.data) {
          // drain root entry
        }
        continue;
      }
      const relPath = mapped.path;
      const relBytes = mapped.pathB64 ? mapped.bytes : undefined;
      if (!memberIsSelected(relPath, params.includePaths)) {
        // tarMembers drains unread data on the next iteration.
        continue;
      }
      const header: ParsedTarHeader = member.header;
      const type = archiveEntryTypeForIndex(header);
      if (type === 'dir') {
        await writeStagedDirectory(state, relPath, header.mode, header.mtime, relBytes);
        continue;
      }
      if (type === 'symlink') {
        await writeStagedSymlink(
          state,
          relPath,
          header.mode,
          header.mtime,
          header.linknameBytes,
          relBytes
        );
        continue;
      }
      if (type === 'hardlink') {
        const targetBytes = normalizeArchivePathBytes(header.linknameBytes);
        const targetPath = targetBytes.toString('utf8');
        if (isPathSelected(targetPath, params.includePaths)) {
          deferred.push({
            relPath,
            relBytes,
            targetPath,
            targetBytes,
            mode: header.mode,
            mtime: header.mtime,
          });
          continue;
        }
        throw new Error(
          `Cannot restore hard link ${relPath}: target ${targetPath} is not selected (select the target too)`
        );
      }
      if (type !== 'file') {
        throw new Error(
          `Cannot restore ${relPath}: unsupported archive member type "${type}"`
        );
      }
      await writeStagedFile(
        state,
        relPath,
        header.mode,
        header.mtime,
        member.data as AsyncIterable<Buffer>,
        header.size,
        relBytes
      );
    }
    if (endReason !== 'marker') {
      throw new Error('Archive stream ended without its end-of-archive marker (truncated?)');
    }
    await pass.drain();
    for (const item of deferred) {
      params.signal?.throwIfAborted();
      const targetDest = relativeDestFor(treeDir, item.targetPath, item.targetBytes);
      const targetStat = await fs.lstat(targetDest).catch(() => null);
      if (!targetStat?.isFile() || targetStat.isSymbolicLink()) {
        throw new Error(
          `Cannot restore hard link ${item.relPath}: target ${item.targetPath} is not available in the restored selection`
        );
      }
      const dest = relativeDestFor(treeDir, item.relPath, item.relBytes);
      await assertNoSymlinkAncestors(treeDir, item.relPath, item.relBytes);
      await fs.mkdir(parentOfPath(dest), { recursive: true, mode: 0o755 });
      const existing = await fs.lstat(dest).catch(() => null);
      if (existing) await fs.rm(dest, { recursive: true, force: true });
      await fs.link(targetDest, dest);
    }
    await finalizeStagedTree(state);
    return finishStageState(state);
  } catch (error) {
    pass.destroy();
    await fs.rm(treeDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    pass.destroy();
  }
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

/** Pack a staged directory into a tar.gz file (for Docker volume restores). */
export async function packDirectoryToTarGz(
  treeDir: string,
  outputPath: string,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted();
  await execFileAsync('tar', ['-czf', outputPath, '-C', treeDir, '.'], {
    maxBuffer: 10 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  });
  const st = await fs.stat(outputPath);
  return st.size;
}

/** Read a byte range of a local plaintext file as a Readable. */
export function openFileRange(
  filePath: string,
  offset: number,
  length: number
): Readable {
  if (length <= 0) return Readable.from([]);
  return createReadStream(filePath, { start: offset, end: offset + length - 1 });
}

/** Read a byte range of a local plaintext file into memory. */
export async function readFileRange(
  filePath: string,
  offset: number,
  length: number
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled);
      if (bytesRead === 0) {
        throw new Error(`Unexpected end of file reading ${offset}+${length} from ${filePath}`);
      }
      filled += bytesRead;
    }
    return buf;
  } finally {
    await handle.close();
  }
}

/** Open a staged file by its exact index path bytes (non-UTF-8 safe). */
export async function openStagedFileStream(
  treeDir: string,
  entry: ArchiveIndexEntry
): Promise<Readable> {
  const relBytes = entry.pathB64 ? archiveEntryPathBytes(entry) : undefined;
  if (!relBytes) {
    return createReadStream(relativeDest(treeDir, entry.path));
  }
  const dest = relativeDestFor(treeDir, entry.path, relBytes);
  if (typeof dest === 'string') return createReadStream(dest);
  const handle = await fs.open(dest, 'r');
  const generator = async function* (): AsyncGenerator<Buffer, void, void> {
    try {
      for (;;) {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead <= 0) return;
        yield chunk.subarray(0, bytesRead);
      }
    } finally {
      await handle.close().catch(() => {});
    }
  };
  return Readable.from(generator());
}

/**
 * Stream a tar.gz of selected archive entries directly from the index (exact
 * raw names/link targets) using caller-supplied data streams for file bodies.
 * Hard links are emitted as regular files with their target's content.
 */
export async function createArchiveSelectionTarGzStream(
  params: Pick<BuildIndexParams, 'historyId' | 'artifactPath' | 'artifactSha256' | 'cacheRoot' | 'signal'>,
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
        const targetPath = normalizeArchivePathBytes(
          archiveEntryLinkTargetBytes(entry)
        ).toString('utf8');
        const target = await findEntry(targetPath);
        if (!target || target.type !== 'file') continue;
        for (const block of buildRawTarHeaderBlocks({
          nameBytes,
          typeflag: '0',
          linkBytes: null,
          size: target.size,
          mode: entry.mode,
          uid: 0,
          gid: 0,
          mtime: entry.mtime,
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

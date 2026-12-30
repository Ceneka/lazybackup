import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import {
  ArchiveIndexCorruptError,
  archiveEntryEnd,
  archiveEntryPathBytes,
  buildArchiveIndexFromRawRanges,
  buildArchiveIndexFromTarStream,
  enforceArchiveIndexCacheCap,
  normalizeArchivePathBytes,
  openArchiveIndexReader,
  openArchiveIndexWriter,
  readArchiveIndex,
  removeArchiveIndex,
  resolveArchiveIndexPath,
  scanArchiveIndex,
  sweepArchiveIndexCache,
} from './archive-index';
import { landChunkedArtifact } from '@/lib/dedup/land';
import { computeNeededChunkIndicesForRanges } from './archive-content';
import { planChunkedArtifact } from '@/lib/dedup/materialize';
import { createLocalChunkStore, type ChunkStore } from '@/lib/dedup/store';
import { tarMembers } from '@/lib/dedup/tar-reader';
import {
  TAR_BLOCK_SIZE,
  TAR_END_OF_ARCHIVE_BYTES,
  buildRawTarHeaderBlocks,
} from '@/lib/dedup/tar-writer';

const tempDirs: string[] = [];

async function tempDir(prefix = 'lazybackup-archive-index-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

type RawEntry = {
  name: string | Buffer;
  typeflag: '0' | '2' | '5';
  data?: Buffer;
  link?: string | Buffer;
  mode?: number;
  mtime?: number;
};

function padToBlock(bytes: Buffer): Buffer {
  const pad = (TAR_BLOCK_SIZE - (bytes.length % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
  return pad ? Buffer.concat([bytes, Buffer.alloc(pad)]) : bytes;
}

/** Build a raw tar stream and record each member's expected offsets. */
function buildRawTar(entries: RawEntry[]): {
  tar: Buffer;
  offsets: Array<{ tarStart: number; dataStart: number; end: number }>;
} {
  const parts: Buffer[] = [];
  const offsets: Array<{ tarStart: number; dataStart: number; end: number }> = [];
  let offset = 0;
  for (const entry of entries) {
    const data = entry.typeflag === '0' ? entry.data ?? Buffer.alloc(0) : Buffer.alloc(0);
    const nameBytes = typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : entry.name;
    const linkBytes =
      entry.link === undefined
        ? undefined
        : typeof entry.link === 'string'
          ? Buffer.from(entry.link, 'utf8')
          : entry.link;
    const blocks = buildRawTarHeaderBlocks({
      nameBytes,
      typeflag: entry.typeflag,
      linkBytes: linkBytes ?? null,
      size: data.length,
      mode: entry.mode ?? (entry.typeflag === '5' ? 0o755 : 0o644),
      uid: 0,
      gid: 0,
      mtime: entry.mtime ?? 1700000000,
      uname: '',
      gname: '',
    });
    const headerBytes = Buffer.concat(blocks);
    const tarStart = offset;
    offset += headerBytes.length;
    const dataStart = offset;
    offset += data.length;
    offset += (TAR_BLOCK_SIZE - (data.length % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
    offsets.push({ tarStart, dataStart, end: offset });
    parts.push(headerBytes, padToBlock(data));
  }
  parts.push(Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES));
  return { tar: Buffer.concat(parts), offsets };
}

async function* chunked(source: Buffer, size = 997): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < source.length; offset += size) {
    yield source.subarray(offset, offset + size);
  }
}

describe('normalizeArchivePathBytes', () => {
  test('normalizes dot segments and rejects traversal, absolute paths and NUL', () => {
    expect(normalizeArchivePathBytes(Buffer.from('./a//b/./c/')).toString()).toBe('a/b/c');
    expect(normalizeArchivePathBytes(Buffer.from('./')).length).toBe(0);
    expect(() => normalizeArchivePathBytes(Buffer.from('../etc/passwd'))).toThrow(/traversal/);
    expect(() => normalizeArchivePathBytes(Buffer.from('a/../../b'))).toThrow(/traversal/);
    expect(() => normalizeArchivePathBytes(Buffer.from('/etc/passwd'))).toThrow(/absolute/);
    expect(() => normalizeArchivePathBytes(Buffer.from('a\0b'))).toThrow(/NUL/);
  });
});

describe('tar member offsets', () => {
  test('tarStart/dataStart match the raw stream including GNU long-name headers', async () => {
    const longName = `root/${'a'.repeat(120)}.txt`;
    const { tar, offsets } = buildRawTar([
      { name: 'root/', typeflag: '5' },
      { name: longName, typeflag: '0', data: Buffer.from('hello') },
      { name: 'root/link', typeflag: '2', link: 'a'.repeat(120) },
    ]);
    let index = 0;
    for await (const member of tarMembers(chunked(tar), { ignoreZeros: false })) {
      expect(member.tarStart).toBe(offsets[index]!.tarStart);
      expect(member.dataStart).toBe(offsets[index]!.dataStart);
      // drain data
      for await (const _chunk of member.data) {
        // noop
      }
      index += 1;
    }
    expect(index).toBe(offsets.length);
  });
});

describe('archive index', () => {
  test('builds from a tar stream, strips the root folder, and streams entries', async () => {
    const cacheRoot = await tempDir();
    const fileData = Buffer.from('config contents\n');
    const { tar, offsets } = buildRawTar([
      { name: 'app/', typeflag: '5' },
      { name: 'app/config.php', typeflag: '0', data: fileData },
      { name: 'app/sub/', typeflag: '5' },
      { name: 'app/sub/link', typeflag: '2', link: '../config.php' },
    ]);
    const sha = createHash('sha256').update(gzipSync(tar)).digest('hex');
    const result = await buildArchiveIndexFromTarStream({
      historyId: 'hist-1',
      artifactPath: '/backups/app.tar.gz',
      artifactSha256: sha,
      sourceType: 'path',
      candidateRootName: 'app',
      cacheRoot,
      tar: chunked(tar),
    });
    expect(result.entries).toBe(3);

    const entries = [];
    for await (const entry of scanArchiveIndex(
      'hist-1',
      { artifactPath: '/backups/app.tar.gz', artifactSha256: sha },
      { root: cacheRoot }
    )) {
      entries.push(entry);
    }
    expect(entries.map((e) => e.path)).toEqual(['config.php', 'sub', 'sub/link']);
    expect(entries[0]!.type).toBe('file');
    expect(entries[0]!.size).toBe(fileData.length);
    expect(entries[0]!.tarStart).toBe(offsets[1]!.tarStart);
    expect(entries[0]!.dataStart).toBe(offsets[1]!.dataStart);
    expect(entries[0]!.mode).toBe(0o644);
    expect(entries[0]!.mtime).toBe(1700000000);
    expect(entries[2]!.type).toBe('symlink');
    expect(entries[2]!.linkTarget).toBe('../config.php');

    // binding mismatch is rejected
    await expect(async () => {
      for await (const _entry of scanArchiveIndex(
        'hist-1',
        { artifactPath: '/other.tar.gz', artifactSha256: sha },
        { root: cacheRoot }
      )) {
        // noop
      }
    }).toThrow(ArchiveIndexCorruptError);
  });

  test('keeps non-UTF-8 and odd names byte-exact', async () => {
    const cacheRoot = await tempDir();
    const nonUtf8 = Buffer.concat([Buffer.from('app/'), Buffer.from([0x66, 0xff, 0x6f])]);
    const odd = 'app/name with spaces\nand newline.txt';
    const { tar } = buildRawTar([
      { name: nonUtf8, typeflag: '0', data: Buffer.from('x') },
      { name: odd, typeflag: '0', data: Buffer.from('y') },
    ]);
    await buildArchiveIndexFromTarStream({
      historyId: 'hist-2',
      artifactPath: '/x.tar.gz',
      artifactSha256: null,
      sourceType: 'path',
      candidateRootName: 'app',
      cacheRoot,
      tar: chunked(tar),
    });
    const read = await readArchiveIndex('hist-2', { root: cacheRoot });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    const non = read.entries.find((e) => e.pathB64);
    expect(non).toBeTruthy();
    expect(archiveEntryPathBytes(non!).equals(Buffer.from([0x66, 0xff, 0x6f]))).toBe(true);
    const oddEntry = read.entries.find((e) => e.path === 'name with spaces\nand newline.txt');
    expect(oddEntry).toBeTruthy();
    expect(oddEntry!.tarStart).toBeGreaterThan(0);
  });

  test('corrupt index is reported and removed; cache cleanup works', async () => {
    const cacheRoot = await tempDir();
    const indexPath = resolveArchiveIndexPath('hist-3', { root: cacheRoot })!;
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, 'not gzip');
    const opened = await openArchiveIndexReader('hist-3', { root: cacheRoot });
    expect(opened.status).toBe('corrupt');

    const { tar } = buildRawTar([{ name: 'f', typeflag: '0', data: Buffer.from('1') }]);
    await buildArchiveIndexFromTarStream({
      historyId: 'hist-4',
      artifactPath: '/a.tar.gz',
      artifactSha256: null,
      sourceType: 'path',
      cacheRoot,
      tar: chunked(tar),
    });
    const removed = await sweepArchiveIndexCache({
      liveHistoryIds: new Set(),
      cacheRoot,
    });
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await removeArchiveIndex('hist-4', { root: cacheRoot })).toBe(false);

    await buildArchiveIndexFromTarStream({
      historyId: 'hist-5',
      artifactPath: '/b.tar.gz',
      artifactSha256: null,
      sourceType: 'path',
      cacheRoot,
      tar: chunked(tar),
    });
    const before = await fs.stat(resolveArchiveIndexPath('hist-5', { root: cacheRoot })!);
    const removedByCap = await enforceArchiveIndexCacheCap({
      root: cacheRoot,
      maxBytes: Math.max(1, before.size - 1),
    });
    expect(removedByCap).toBe(1);
  });
});

describe('dedup raw range reading', () => {
  test('builds the index reading only header chunks and extracts a small range', async () => {
    const cacheRoot = await tempDir();
    const workDir = await tempDir();
    const big = Buffer.alloc(2 * 1024 * 1024);
    let state = 0x12345678;
    for (let i = 0; i < big.length; i += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      big[i] = state & 0xff;
    }
    const small = Buffer.from('tiny config\n');
    const { tar, offsets } = buildRawTar([
      { name: 'root/', typeflag: '5' },
      { name: 'root/big.bin', typeflag: '0', data: big },
      { name: 'root/config.php', typeflag: '0', data: small },
    ]);
    const gzPath = path.join(workDir, 'app.tar.gz');
    await fs.writeFile(gzPath, gzipSync(tar));

    const store = createLocalChunkStore({ baseDir: path.join(workDir, 'store') });
    const landed = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName: 'app.tar.gz',
      store,
      manifestRelPath: 'app.tar.gz.chunks.json',
      encryption: null,
    });
    const plan = await planChunkedArtifact({
      store,
      manifestRelPath: landed.manifestRelPath,
      expectedManifestSha256: landed.manifestSha256,
    });
    const rawSizes: number[] = [];
    for await (const _chunk of plan.open({
      onChunk: (position, raw) => {
        rawSizes[position] = raw.length;
      },
    })) {
      // consume
    }
    expect(rawSizes.length).toBe(plan.manifest.chunkCount);
    expect(rawSizes.reduce((a, b) => a + b, 0)).toBe(tar.length);

    // Count pack range reads while building the index from raw ranges.
    let chunksFetched = 0;
    const withCountedReads = (onRanges: (count: number) => void): ChunkStore =>
      new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'readPackRanges') {
            return async (packId: string, ranges: { offset: number; length: number }[], signal?: AbortSignal) => {
              onRanges(ranges.length);
              return target.readPackRanges(packId, ranges, signal);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    const countedStore = withCountedReads((count) => {
      chunksFetched += count;
    });
    const countingPlan = await planChunkedArtifact({
      store: countedStore,
      manifestRelPath: landed.manifestRelPath,
      expectedManifestSha256: landed.manifestSha256,
    });
    const reader = countingPlan.createRawRangeReader(rawSizes);
    await buildArchiveIndexFromRawRanges({
      historyId: 'hist-dedup',
      artifactPath: '/backups/app.tar.gz.chunks.json',
      artifactSha256: landed.manifestSha256,
      sourceType: 'path',
      candidateRootName: 'root',
      cacheRoot,
      reader,
    });
    const totalChunks = plan.manifest.chunkCount;
    // Indexing skipped the big file body: only header chunks were read.
    expect(totalChunks).toBeGreaterThan(5);
    expect(chunksFetched).toBeLessThan(totalChunks);

    const read = await readArchiveIndex('hist-dedup', { root: cacheRoot });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    const bigEntry = read.entries.find((e) => e.path === 'big.bin')!;
    const smallEntry = read.entries.find((e) => e.path === 'config.php')!;
    expect(bigEntry.tarStart).toBe(offsets[1]!.tarStart);
    expect(bigEntry.dataStart).toBe(offsets[1]!.dataStart);
    expect(archiveEntryEnd(bigEntry)).toBe(offsets[1]!.end);
    expect(smallEntry.dataStart).toBe(offsets[2]!.dataStart);

    // Reading the small file reads only the chunks covering it.
    let extractionRanges = 0;
    const extractionStore = withCountedReads((count) => {
      extractionRanges += count;
    });
    const neededForSmall = computeNeededChunkIndicesForRanges(rawSizes, [
      { offset: smallEntry.dataStart, length: smallEntry.size },
    ]);
    expect(neededForSmall.length).toBeLessThan(totalChunks);
    const extractPlan = await planChunkedArtifact({
      store: extractionStore,
      manifestRelPath: landed.manifestRelPath,
      expectedManifestSha256: landed.manifestSha256,
      neededChunkIndices: neededForSmall,
    });
    expect(() => extractPlan.open()).toThrow(/partial/);
    const extractReader = extractPlan.createRawRangeReader(rawSizes);
    const bytes = await extractReader.readBuffer(smallEntry.dataStart, smallEntry.size);
    expect(bytes.equals(small)).toBe(true);
    expect(extractionRanges).toBeLessThanOrEqual(2);

    // Range crossing chunk boundaries matches the raw tar.
    const slice = await reader.readBuffer(100, 2000);
    expect(slice.equals(tar.subarray(100, 2100))).toBe(true);
  });

  test('a corrupt chunk fails the raw range read', async () => {
    const workDir = await tempDir();
    const data = Buffer.alloc(200 * 1024);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 17) & 0xff;
    const { tar } = buildRawTar([{ name: 'f.bin', typeflag: '0', data }]);
    const gzPath = path.join(workDir, 'f.tar.gz');
    await fs.writeFile(gzPath, gzipSync(tar));
    const baseDir = path.join(workDir, 'store');
    const store = createLocalChunkStore({ baseDir });
    const landed = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName: 'f.tar.gz',
      store,
      manifestRelPath: 'f.tar.gz.chunks.json',
      encryption: null,
    });
    const plan = await planChunkedArtifact({
      store,
      manifestRelPath: landed.manifestRelPath,
      expectedManifestSha256: landed.manifestSha256,
    });
    const rawSizes: number[] = [];
    for await (const _chunk of plan.open({
      onChunk: (position, raw) => {
        rawSizes[position] = raw.length;
      },
    })) {
      // consume
    }
    // Corrupt every pack byte.
    const packsDir = path.join(baseDir, '.lazybackup-chunks', 'packs');
    for (const name of await fs.readdir(packsDir)) {
      const full = path.join(packsDir, name);
      const bytes = await fs.readFile(full);
      bytes.fill(0x41, 0, Math.min(bytes.length, 64));
      await fs.writeFile(full, bytes);
    }
    const reader = plan.createRawRangeReader(rawSizes);
    await expect(reader.readBuffer(0, 1024)).rejects.toThrow(/integrity check failed/i);
  });
});
describe('multi-GB offsets', () => {
  test('index offsets and chunk-range math keep exact precision beyond 4 GiB', async () => {
    const cacheRoot = await tempDir();
    const tarStart = 4_500_000_000;
    const dataStart = tarStart + 1024;
    const size = 1_500_000_000;
    const writer = await openArchiveIndexWriter(
      'hist-big',
      {
        format: 'lazybackup-archive-index',
        version: 1,
        historyId: 'hist-big',
        artifactPath: '/big.tar.gz',
        artifactSha256: null,
        sourceType: 'docker_volume',
        createdAt: new Date().toISOString(),
      },
      { root: cacheRoot }
    );
    await writer.addEntry({
      path: 'big.bin',
      type: 'file',
      size,
      mtime: 1700000000,
      mode: 0o644,
      tarStart,
      dataStart,
    });
    await writer.commit();
    const read = await readArchiveIndex('hist-big', { root: cacheRoot });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    const entry = read.entries[0]!;
    expect(entry.tarStart).toBe(tarStart);
    expect(entry.dataStart).toBe(dataStart);
    expect(entry.size).toBe(size);
    expect(archiveEntryEnd(entry)).toBe(
      dataStart + size + ((512 - (size % 512)) % 512)
    );

    const chunkSize = 512 * 1024;
    const totalChunks = 12_000; // 6.29 GB
    const rawSizes = new Array<number>(totalChunks).fill(chunkSize);
    const offset = 4_500_000_123;
    const length = 700_000;
    const needed = computeNeededChunkIndicesForRanges(rawSizes, [{ offset, length }]);
    const first = Math.floor(offset / chunkSize);
    const last = Math.floor((offset + length - 1) / chunkSize);
    expect(needed).toEqual(
      Array.from({ length: last - first + 1 }, (_, index) => first + index)
    );
  });
});

test('an instance without a data dir keeps its index in one temp folder', () => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const first = resolveArchiveIndexPath('hist-tmp');
    expect(first).toStartWith(path.join(os.tmpdir(), 'lazybackup-archive-index-'));
    // The next poll has to find what the build wrote.
    expect(resolveArchiveIndexPath('hist-tmp')).toBe(first);
    expect(resolveArchiveIndexPath('hist-tmp', { root: null })).toBeNull();
  } finally {
    if (previous !== undefined) process.env.DATABASE_URL = previous;
  }
});

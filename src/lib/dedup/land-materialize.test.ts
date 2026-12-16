import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { decryptLocalFile } from '@/lib/crypto/files';
import { deriveChunkKey } from './chunk-id';
import { assertArchiveChunkCount, landChunkedArtifact } from './land';
import { materializeChunkedArtifact } from './materialize';
import {
  CHUNK_MANIFEST_VERSION,
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_CHUNKS,
  assertManifestChunkCount,
  chunkManifestName,
  parseChunkManifest,
  serializeChunkManifest,
  type ChunkManifest,
} from './manifest';
import {
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  indexFileName,
  packFileName,
  packIdFromIndexName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
} from './pack-index';
import {
  createLocalChunkStore,
  type ChunkStore,
  type LocalChunkStore,
} from './store';

const tempDirs: string[] = [];

async function tempDir(prefix = 'lazybackup-dedup-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sha256(input: Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Deterministic data mixing compressible text/zeros with varying bytes. */
function makeCompressibleData(size = 6 * 1024 * 1024): Buffer {
  let state = 0x12345678;
  const nextByte = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  const out = Buffer.allocUnsafe(size);
  const text = Buffer.from('lazybackup dedup local roundtrip payload line 0123456789\n');
  let pos = 0;
  while (pos < size) {
    const mode = nextByte() % 4;
    if (mode === 0) {
      const len = Math.min(size - pos, 4096 + (nextByte() << 4));
      for (let i = 0; i < len; i += 1) out[pos++] = nextByte();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 2048 + nextByte() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = text[i % text.length]!;
    } else if (mode === 2) {
      const len = Math.min(size - pos, 1024 + nextByte() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + nextByte());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 31 + i) & 0xff;
    }
  }
  return out;
}

async function gzipToFile(data: Buffer, dir: string, fileName: string): Promise<string> {
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, gzipSync(data, { level: 6 }));
  return filePath;
}

async function gzipTest(filePath: string): Promise<boolean> {
  const proc = Bun.spawn(['gzip', '-t', filePath], { stdout: 'ignore', stderr: 'pipe' });
  const code = await proc.exited;
  return code === 0;
}

async function readGzipDecompressed(filePath: string): Promise<Buffer> {
  return gunzipSync(await fs.readFile(filePath));
}

async function writeManualPack(
  store: LocalChunkStore,
  dir: string,
  blobs: Array<{ id: string; bytes: Buffer }>
): Promise<{ packId: string; packBytes: Buffer }> {
  const packBytes = Buffer.concat(blobs.map((blob) => blob.bytes));
  const packId = sha256(packBytes);
  const tempPath = path.join(dir, `manual-pack-${packId}.tmp`);
  await fs.writeFile(tempPath, packBytes, { mode: 0o600 });
  await store.putPack(packId, tempPath);
  let offset = 0;
  const chunks = blobs.map((blob) => {
    const entry: [string, number, number] = [blob.id, offset, blob.bytes.length];
    offset += blob.bytes.length;
    return entry;
  });
  const index: ChunkIndex = {
    format: PACK_INDEX_FORMAT,
    version: PACK_INDEX_VERSION,
    pack: packId,
    packSize: packBytes.length,
    encryption: 'none',
    chunks,
  };
  await store.putIndex(indexFileName(packId, false), serializeChunkIndex(index));
  return { packId, packBytes };
}

async function findPlainPackForChunk(
  store: LocalChunkStore,
  chunkId: string
): Promise<string | null> {
  for (const info of await store.listIndexes()) {
    if (!info.name.endsWith('.idx')) continue;
    const packId = packIdFromIndexName(info.name)!;
    const index = parseChunkIndex(await store.readIndex(info.name), {
      packId,
      encryption: 'none',
    });
    if (index.chunks.some(([id]) => id === chunkId)) return index.pack;
  }
  return null;
}

function manualManifest(
  chunks: string[],
  rawSize: number,
  contentSha256: string,
  archive = 'bomb.gz'
): ChunkManifest {
  return {
    format: 'lazybackup-chunks',
    version: 2,
    createdAt: new Date().toISOString(),
    archive,
    encoding: 'gzip-members',
    encryption: null,
    chunker: {
      algorithm: 'fastcdc-gear32-v1',
      min: 65536,
      avg: 131072,
      max: 524288,
    },
    store: '.lazybackup-chunks',
    chunks,
    packs: [...new Set(chunks)].sort(),
    rawSize,
    contentSha256,
  };
}

describe('local chunk store round-trip', () => {
  test('land, materialize and verify a multi-MB gzip artifact', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData();
    const input = await gzipToFile(data, dir, 'mydb.sql.gz');

    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'mydb.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mydb.sql.gz'),
      encryption: null,
    });

    expect(landed.stats.chunks).toBeGreaterThan(1);
    expect(landed.stats.newChunks).toBeGreaterThan(0);
    expect(landed.stats.reusedChunks).toBe(0);
    expect(landed.stats.rawBytes).toBe(data.length);
    expect(landed.stats.packsWritten).toBeGreaterThan(0);
    expect(landed.log).toContain('Deduplicated storage:');
    expect(landed.log).toContain('mydb.sql.gz.chunks.json');
    expect(landed.manifestSha256).toBe(
      createHash('sha256').update(landed.manifestBytes).digest('hex')
    );

    const manifestPath = path.join(baseDir, 'mydb.sql.gz.chunks.json');
    const storedManifestBytes = await fs.readFile(manifestPath);
    expect(storedManifestBytes.equals(landed.manifestBytes)).toBe(true);
    const manifest = parseChunkManifest(storedManifestBytes);
    expect(manifest.version).toBe(2);
    expect(CHUNK_MANIFEST_VERSION).toBe(2);
    expect(manifest.archive).toBe('mydb.sql.gz');
    expect(manifest.encryption).toBeNull();
    expect(manifest.rawSize).toBe(data.length);
    expect(manifest.contentSha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(manifest.store).toBe('.lazybackup-chunks');
    expect(manifest.chunks).toHaveLength(landed.stats.chunks);

    const packs = await store.listPacks();
    const indexes = await store.listIndexes();
    expect(packs).toHaveLength(landed.stats.packsWritten);
    expect(indexes).toHaveLength(landed.stats.packsWritten);
    expect(manifest.packs).toEqual(packs.map((pack) => pack.name).sort());
    expect(new Set(manifest.packs).size).toBe(manifest.packs.length);
    const indexedIds = new Set<string>();
    for (const info of indexes) {
      const packId = packIdFromIndexName(info.name)!;
      expect(info.name).toBe(indexFileName(packId, false));
      const index = parseChunkIndex(await store.readIndex(info.name), {
        packId,
        encryption: 'none',
      });
      const pack = packs.find((p) => p.name === packId);
      expect(pack).toBeTruthy();
      expect(index.packSize).toBe(pack!.size);
      for (const [id] of index.chunks) indexedIds.add(id);
      expect(
        (await fs.stat(path.join(baseDir, CHUNK_STORE_DIR, 'packs', packFileName(packId))))
          .size
      ).toBe(pack!.size);
    }
    for (const id of manifest.chunks) expect(indexedIds.has(id)).toBe(true);

    const outDir = path.join(dir, 'out');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'mydb.sql.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: outDir,
    });
    expect(materialized.archiveName).toBe('mydb.sql.gz');
    expect(materialized.localPath).toBe(path.join(outDir, 'mydb.sql.gz'));
    expect(await gzipTest(materialized.localPath)).toBe(true);
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);

    // Materialization is deterministic; its gzip content matches the source.
    const second = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'mydb.sql.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out-2'),
    });
    expect(
      (await fs.readFile(second.localPath)).equals(await fs.readFile(materialized.localPath))
    ).toBe(true);
  });

  test('same input lands zero new chunks; a small middle insertion adds few chunks and one pack', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const data = makeCompressibleData();
    const firstInput = await gzipToFile(data, dir, 'first.gz');

    const first = await landChunkedArtifact({
      localFilePath: firstInput,
      archiveName: 'mydb.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mydb.sql.gz'),
      encryption: null,
    });
    expect(first.stats.newChunks).toBeGreaterThan(0);
    expect(first.stats.reusedChunks).toBe(0);
    expect(first.stats.packsWritten).toBeGreaterThan(0);

    const second = await landChunkedArtifact({
      localFilePath: firstInput,
      archiveName: 'mydb.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mydb.sql.gz'),
      encryption: null,
    });
    expect(second.stats.newChunks).toBe(0);
    expect(second.stats.packsWritten).toBe(0);
    expect(second.stats.chunks).toBe(first.stats.chunks);
    expect(second.stats.uniqueChunks).toBe(first.stats.uniqueChunks);
    expect(second.stats.reusedChunks).toBe(first.stats.uniqueChunks);
    const secondManifest = parseChunkManifest(second.manifestBytes);
    expect(secondManifest.packs).toEqual(parseChunkManifest(first.manifestBytes).packs);

    // Insert a small block in the middle of the data.
    const mid = Math.floor(data.length / 2);
    const insertion = Buffer.from('INSERTED-MIDDLE-BLOCK-'.repeat(400), 'utf8');
    const modified = Buffer.concat([data.subarray(0, mid), insertion, data.subarray(mid)]);
    const modifiedInput = await gzipToFile(modified, dir, 'modified.gz');
    const third = await landChunkedArtifact({
      localFilePath: modifiedInput,
      archiveName: 'mydb.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mydb.sql.gz'),
      encryption: null,
    });
    expect(third.stats.newChunks).toBeGreaterThan(0);
    expect(third.stats.newChunks).toBeLessThan(third.stats.chunks * 0.1);
    expect(third.stats.reusedChunks).toBeGreaterThan(0);
    expect(third.stats.packsWritten).toBe(1);

    const outDir = path.join(dir, 'out-modified');
    const restored = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'mydb.sql.gz.chunks.json',
      outputDir: outDir,
    });
    expect((await readGzipDecompressed(restored.localPath)).equals(modified)).toBe(true);
  });

  test('small packTargetBytes forces several packs and still materializes correctly', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData(1500 * 1024);
    const input = await gzipToFile(data, dir, 'multi.tar.gz');
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'multi.tar.gz',
      store,
      manifestRelPath: chunkManifestName('multi.tar.gz'),
      encryption: null,
      packTargetBytes: 2048,
    });
    expect(landed.stats.packsWritten).toBeGreaterThan(1);
    expect((await store.listPacks())).toHaveLength(landed.stats.packsWritten);
    expect((await store.listIndexes())).toHaveLength(landed.stats.packsWritten);
    const multiManifest = parseChunkManifest(landed.manifestBytes);
    expect(multiManifest.packs).toEqual(
      (await store.listPacks()).map((pack) => pack.name).sort()
    );
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'multi.tar.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out-multi'),
    });
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);
  });

  test('version-folder manifest records ../.lazybackup-chunks and lists at depth 2', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData(1024 * 1024);
    const input = await gzipToFile(data, dir, 'vol.tar.gz');
    const relPath = '2026-12-16_03-00-00/vol.tar.gz.chunks.json';
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'vol.tar.gz',
      store,
      manifestRelPath: relPath,
      encryption: null,
    });
    const manifest = parseChunkManifest(
      await fs.readFile(path.join(baseDir, relPath))
    );
    expect(manifest.store).toBe('../.lazybackup-chunks');
    expect(await store.listManifests()).toEqual([relPath]);
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: relPath,
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out'),
    });
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);
  });

  test('rejects non-gzip input without writing a manifest', async () => {
    const dir = await tempDir();
    const store: LocalChunkStore = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const input = path.join(dir, 'not-gzip.gz');
    await fs.writeFile(input, 'definitely not gzip bytes');
    await expect(
      landChunkedArtifact({
        localFilePath: input,
        archiveName: 'not-gzip.gz',
        store,
        manifestRelPath: chunkManifestName('not-gzip.gz'),
        encryption: null,
      })
    ).rejects.toThrow(/not a gzip file/i);
    expect(await store.listManifests()).toEqual([]);
    expect(await store.listPacks()).toEqual([]);
    expect(await store.listIndexes()).toEqual([]);
  });

  test('A1 limits: oversized manifest rejected and manifest chunk cap enforced', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData(200 * 1024);
    const input = await gzipToFile(data, dir, 'mydb.sql.gz');
    await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'mydb.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mydb.sql.gz'),
      encryption: null,
    });

    const bigManifestPath = path.join(baseDir, 'big.chunks.json');
    await fs.writeFile(bigManifestPath, '');
    await fs.truncate(bigManifestPath, MAX_MANIFEST_BYTES + 1);
    await expect(store.readManifest('big.chunks.json')).rejects.toThrow(
      /exceeds maximum size/i
    );

    expect(() => assertManifestChunkCount(MAX_MANIFEST_CHUNKS)).not.toThrow();
    expect(() => assertManifestChunkCount(MAX_MANIFEST_CHUNKS + 1)).toThrow(
      /too many chunks/i
    );
    expect(() => assertArchiveChunkCount(MAX_MANIFEST_CHUNKS)).not.toThrow();
    expect(() => assertArchiveChunkCount(MAX_MANIFEST_CHUNKS + 1)).toThrow(
      /too large for deduplicated storage/i
    );
  });

  test('A1 materialize bounds decompressed chunk output before appending', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    // A raw piece bigger than CHUNKER_V1.max that still compresses small.
    const raw = Buffer.alloc(600 * 1024, 0x41);
    const id = createHash('sha256').update(raw).digest('hex');
    const blob = gzipSync(raw);
    await writeManualPack(store, dir, [{ id, bytes: blob }]);
    const manifest = manualManifest(
      [id],
      raw.length,
      createHash('sha256').update(raw).digest('hex')
    );
    await fs.writeFile(
      path.join(baseDir, chunkManifestName('bomb.gz')),
      serializeChunkManifest(manifest)
    );
    const error = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('bomb.gz'),
      outputDir: path.join(dir, 'out-bomb'),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/integrity/i);
    expect(
      await fs.stat(path.join(dir, 'out-bomb', 'bomb.gz')).catch(() => null)
    ).toBeNull();
  });

  test('materialize uses provided manifestBytes without re-reading the manifest', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData(300 * 1024);
    const input = await gzipToFile(data, dir, 'once.gz');
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'once.gz',
      store,
      manifestRelPath: chunkManifestName('once.gz'),
      encryption: null,
    });
    let manifestReads = 0;
    const counting: ChunkStore = {
      label: store.label,
      listPacks: (signal) => store.listPacks(signal),
      listIndexes: (signal) => store.listIndexes(signal),
      putPack: (packId, localFilePath, signal) =>
        store.putPack(packId, localFilePath, signal),
      putIndex: (name, bytes, signal) => store.putIndex(name, bytes, signal),
      readIndex: (name, signal) => store.readIndex(name, signal),
      readPackRanges: (packId, ranges, signal) =>
        store.readPackRanges(packId, ranges, signal),
      deletePacks: (packIds, signal) => store.deletePacks(packIds, signal),
      deleteIndexes: (names, signal) => store.deleteIndexes(names, signal),
      putManifest: (relPath, bytes, signal) =>
        store.putManifest(relPath, bytes, signal),
      readManifest: (relPath, signal) => {
        manifestReads += 1;
        return store.readManifest(relPath, signal);
      },
      listManifests: (signal) => store.listManifests(signal),
      sweepTemp: (olderThanMs, signal) => store.sweepTemp(olderThanMs, signal),
      dispose: () => store.dispose(),
    };
    const materialized = await materializeChunkedArtifact({
      store: counting,
      manifestRelPath: 'once.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      manifestBytes: landed.manifestBytes,
      outputDir: path.join(dir, 'out-provided'),
    });
    expect(manifestReads).toBe(0);
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);

    await materializeChunkedArtifact({
      store: counting,
      manifestRelPath: 'once.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out-read'),
    });
    expect(manifestReads).toBe(1);
  });

  test('materialize verifies the manifest sha before parsing JSON', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    await fs.mkdir(baseDir, { recursive: true });
    const store = createLocalChunkStore({ baseDir });
    await fs.writeFile(path.join(baseDir, 'bad.chunks.json'), '{not json');
    const error = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'bad.chunks.json',
      expectedManifestSha256: '0'.repeat(64),
      outputDir: path.join(dir, 'out-bad-json'),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('integrity check failed');
    expect((error as Error).message).not.toContain('Invalid chunk manifest');
  });

  test('missing chunk, corrupt pack and bad manifest sha fail with clear errors', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeCompressibleData(1200 * 1024);
    const input = await gzipToFile(data, dir, 'db.sql.gz');
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'db.sql.gz',
      store,
      manifestRelPath: chunkManifestName('db.sql.gz'),
      encryption: null,
    });
    const manifest = parseChunkManifest(landed.manifestBytes);

    const badShaError = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'db.sql.gz.chunks.json',
      expectedManifestSha256: '0'.repeat(64),
      outputDir: path.join(dir, 'out-bad-sha'),
    }).catch((error: unknown) => error);
    expect(badShaError).toBeInstanceOf(Error);
    expect((badShaError as Error).message).toContain('integrity');
    await expect(fs.stat(path.join(dir, 'out-bad-sha', 'db.sql.gz'))).rejects.toThrow();

    const chunkId = manifest.chunks[0]!;
    const packId = await findPlainPackForChunk(store, chunkId);
    expect(packId).not.toBeNull();
    const packPath = path.join(baseDir, CHUNK_STORE_DIR, 'packs', packFileName(packId!));
    const originalBytes = await fs.readFile(packPath);

    const corrupted = Buffer.from(originalBytes);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    await fs.writeFile(packPath, corrupted);
    const corruptError = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'db.sql.gz.chunks.json',
      outputDir: path.join(dir, 'out-corrupt'),
    }).catch((error: unknown) => error);
    expect(corruptError).toBeInstanceOf(Error);
    expect((corruptError as Error).message).toMatch(/integrity/i);
    await expect(fs.stat(path.join(dir, 'out-corrupt', 'db.sql.gz'))).rejects.toThrow();

    await fs.writeFile(packPath, originalBytes);
    await fs.rm(packPath);
    const missingError = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'db.sql.gz.chunks.json',
      outputDir: path.join(dir, 'out-missing'),
    }).catch((error: unknown) => error);
    expect(missingError).toBeInstanceOf(Error);
    expect((missingError as Error).message).toContain(
      `Chunk ${chunkId} referenced by db.sql.gz.chunks.json is missing from ${store.label}`
    );
    expect((missingError as Error).message).toMatch(/unreadable chunk index/i);
  });

  test('plain and encrypted runs in the same store never reuse each other', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'config-mixed', [recipient]);
    const data = makeCompressibleData(900 * 1024);
    const input = await gzipToFile(data, dir, 'mixed.sql.gz');

    const plainFirst = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'mixed.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mixed.sql.gz'),
      encryption: null,
    });
    expect(plainFirst.stats.newChunks).toBeGreaterThan(0);

    const encrypted = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'mixed.sql.gz',
      store,
      manifestRelPath: 'encrypted/mixed.sql.gz.chunks.json',
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
    });
    expect(encrypted.stats.newChunks).toBe(encrypted.stats.uniqueChunks);
    expect(encrypted.stats.reusedChunks).toBe(0);
    expect(encrypted.stats.packsWritten).toBeGreaterThan(0);

    const plainAgain = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'mixed.sql.gz',
      store,
      manifestRelPath: chunkManifestName('mixed.sql.gz'),
      encryption: null,
    });
    expect(plainAgain.stats.newChunks).toBe(0);
    expect(plainAgain.stats.packsWritten).toBe(0);

    const plainOut = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'mixed.sql.gz.chunks.json',
      outputDir: path.join(dir, 'out-plain'),
    });
    expect((await readGzipDecompressed(plainOut.localPath)).equals(data)).toBe(true);
    const encOut = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'encrypted/mixed.sql.gz.chunks.json',
      identities: [identity],
      outputDir: path.join(dir, 'out-enc'),
    });
    expect((await readGzipDecompressed(encOut.localPath)).equals(data)).toBe(true);
  });

  test('a run aborted after uploading a pack leaves no index and the next run succeeds', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const baseStore = createLocalChunkStore({ baseDir });
    const controller = new AbortController();
    const abortingStore: ChunkStore = {
      label: baseStore.label,
      listPacks: (signal) => baseStore.listPacks(signal),
      listIndexes: (signal) => baseStore.listIndexes(signal),
      putPack: async (packId, localFilePath, signal) => {
        await baseStore.putPack(packId, localFilePath, signal);
        controller.abort(new Error('aborted after pack upload'));
      },
      putIndex: (name, bytes, signal) => baseStore.putIndex(name, bytes, signal),
      readIndex: (name, signal) => baseStore.readIndex(name, signal),
      readPackRanges: (packId, ranges, signal) =>
        baseStore.readPackRanges(packId, ranges, signal),
      deletePacks: (packIds, signal) => baseStore.deletePacks(packIds, signal),
      deleteIndexes: (names, signal) => baseStore.deleteIndexes(names, signal),
      putManifest: (relPath, bytes, signal) =>
        baseStore.putManifest(relPath, bytes, signal),
      readManifest: (relPath, signal) => baseStore.readManifest(relPath, signal),
      listManifests: (signal) => baseStore.listManifests(signal),
      sweepTemp: (olderThanMs, signal) => baseStore.sweepTemp(olderThanMs, signal),
      dispose: () => baseStore.dispose(),
    };
    const data = makeCompressibleData(600 * 1024);
    const input = await gzipToFile(data, dir, 'abort.sql.gz');

    const error = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'abort.sql.gz',
      store: abortingStore,
      manifestRelPath: chunkManifestName('abort.sql.gz'),
      encryption: null,
      packTargetBytes: 2048,
      signal: controller.signal,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/aborted after pack upload/);

    const orphanPacks = await baseStore.listPacks();
    expect(orphanPacks.length).toBeGreaterThan(0);
    expect(await baseStore.listIndexes()).toEqual([]);
    expect(await baseStore.listManifests()).toEqual([]);

    const next = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'abort.sql.gz',
      store: baseStore,
      manifestRelPath: chunkManifestName('abort.sql.gz'),
      encryption: null,
      packTargetBytes: 4096,
    });
    expect(next.stats.newChunks).toBe(next.stats.uniqueChunks);
    const materialized = await materializeChunkedArtifact({
      store: baseStore,
      manifestRelPath: 'abort.sql.gz.chunks.json',
      expectedManifestSha256: next.manifestSha256,
      outputDir: path.join(dir, 'out-next'),
    });
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);
  });
});

describe('encrypted chunk store round-trip', () => {
  test('lands age-encrypted packs and indexes, materializes and reencrypts', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const reencrypt = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'config-1', [recipient]);
    const data = makeCompressibleData(2 * 1024 * 1024);
    const input = await gzipToFile(data, dir, 'secret.sql.gz');

    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'secret.sql.gz',
      store,
      manifestRelPath: chunkManifestName('secret.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
    });
    const manifest = parseChunkManifest(landed.manifestBytes);
    expect(manifest.version).toBe(2);
    expect(manifest.encryption).toBe('age');
    expect(manifest.rawSize).toBeUndefined();
    expect(manifest.contentSha256).toBeUndefined();
    expect(typeof manifest.sealed).toBe('string');
    expect(manifest.store).toBe('.lazybackup-chunks');

    const packs = await store.listPacks();
    const indexes = await store.listIndexes();
    expect(packs).toHaveLength(landed.stats.packsWritten);
    expect(indexes).toHaveLength(landed.stats.packsWritten);
    for (const info of indexes) {
      expect(info.name.endsWith('.idx.age')).toBe(true);
      const stored = await fs.readFile(
        path.join(baseDir, CHUNK_STORE_DIR, 'index', info.name)
      );
      expect(stored.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
      expect(stored.toString('utf8').startsWith('age-encryption.org/v1')).toBe(true);
    }
    for (const info of packs) {
      const stored = await fs.readFile(
        path.join(baseDir, CHUNK_STORE_DIR, 'packs', packFileName(info.name))
      );
      expect(stored.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
      expect(stored.toString('utf8').startsWith('age-encryption.org/v1')).toBe(true);
    }
    // The manifest itself does not contain plaintext chunk ids for the data.
    expect(manifest.chunks[0]).not.toBe(
      createHash('sha256').update(data).digest('hex')
    );

    const withoutIdentities = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'secret.sql.gz.chunks.json',
      outputDir: path.join(dir, 'no-keys'),
    }).catch((error: unknown) => error);
    expect(withoutIdentities).toBeInstanceOf(Error);
    expect((withoutIdentities as Error).message).toMatch(/identities/i);

    const outDir = path.join(dir, 'out');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'secret.sql.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      identities: [identity],
      outputDir: outDir,
    });
    expect(await gzipTest(materialized.localPath)).toBe(true);
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);

    const reencrypted = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'secret.sql.gz.chunks.json',
      identities: [identity],
      reencryptRecipients: [reencrypt.recipient],
      outputDir: path.join(dir, 'out-reencrypted'),
    });
    expect(reencrypted.localPath).toBe(
      path.join(dir, 'out-reencrypted', 'secret.sql.gz.age')
    );
    const decryptedPath = path.join(dir, 'decrypted-secret.sql.gz');
    await decryptLocalFile(reencrypted.localPath, [reencrypt.identity], decryptedPath);
    expect(await gzipTest(decryptedPath)).toBe(true);
    expect((await readGzipDecompressed(decryptedPath)).equals(data)).toBe(true);
    expect((await readGzipDecompressed(reencrypted.localPath.replace(/\.age$/, ''))).equals(data)).toBe(
      true
    );
  });

  test('B1: adding a recovery recipient restarts dedup and the new set alone restores', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const keyA = await generateAgeKeyPair();
    const keyB = await generateAgeKeyPair();
    const data = makeCompressibleData(1200 * 1024);
    const input = await gzipToFile(data, dir, 'recovery.sql.gz');
    const keyAOnly = deriveChunkKey(keyA.identity, 'config-recovery', [keyA.recipient]);
    const keyAB = deriveChunkKey(keyA.identity, 'config-recovery', [
      keyA.recipient,
      keyB.recipient,
    ]);
    expect(keyAOnly.equals(keyAB)).toBe(false);

    const first = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'recovery.sql.gz',
      store,
      manifestRelPath: chunkManifestName('recovery.sql.gz'),
      encryption: { recipients: [keyA.recipient], chunkKey: keyAOnly },
      identities: [keyA.identity],
    });
    const manifest1 = parseChunkManifest(first.manifestBytes);
    expect(first.stats.newChunks).toBeGreaterThan(0);

    const second = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'recovery.sql.gz',
      store,
      manifestRelPath: chunkManifestName('recovery.sql.gz'),
      encryption: {
        recipients: [keyA.recipient, keyB.recipient],
        chunkKey: keyAB,
      },
      identities: [keyA.identity, keyB.identity],
    });
    const manifest2 = parseChunkManifest(second.manifestBytes);
    expect(second.stats.newChunks).toBe(second.stats.uniqueChunks);
    expect(second.stats.newChunks).toBeGreaterThan(0);
    expect(second.stats.reusedChunks).toBe(0);
    const oldIds = new Set(manifest1.chunks);
    expect(manifest2.chunks.some((id) => oldIds.has(id))).toBe(false);

    // Only identity B (the added recovery recipient) is needed to restore.
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'recovery.sql.gz.chunks.json',
      expectedManifestSha256: second.manifestSha256,
      identities: [keyB.identity],
      outputDir: path.join(dir, 'out-recovery'),
    });
    expect(await gzipTest(materialized.localPath)).toBe(true);
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);
  });

  test('encrypted multi-pack landing with small packTargetBytes roundtrips', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'config-multi', [recipient]);
    const data = makeCompressibleData(700 * 1024);
    const input = await gzipToFile(data, dir, 'multi-secret.sql.gz');
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'multi-secret.sql.gz',
      store,
      manifestRelPath: chunkManifestName('multi-secret.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 2048,
    });
    expect(landed.stats.packsWritten).toBeGreaterThan(1);
    const indexes = await store.listIndexes();
    expect(indexes).toHaveLength(landed.stats.packsWritten);
    for (const info of indexes) expect(info.name.endsWith('.idx.age')).toBe(true);
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'multi-secret.sql.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      identities: [identity],
      outputDir: path.join(dir, 'out-multi-secret'),
    });
    expect((await readGzipDecompressed(materialized.localPath)).equals(data)).toBe(true);
  });

  test('encrypted pack corruption fails integrity', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'config-2', [recipient]);
    const data = makeCompressibleData(1100 * 1024);
    const input = await gzipToFile(data, dir, 'secret.gz');
    await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'secret.gz',
      store,
      manifestRelPath: chunkManifestName('secret.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
    });
    const packs = await store.listPacks();
    expect(packs.length).toBeGreaterThan(0);
    const packPath = path.join(
      baseDir,
      CHUNK_STORE_DIR,
      'packs',
      packFileName(packs[0]!.name)
    );
    const bytes = await fs.readFile(packPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    await fs.writeFile(packPath, bytes);
    const error = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'secret.gz.chunks.json',
      identities: [identity],
      outputDir: path.join(dir, 'out'),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/integrity/i);
  });
});

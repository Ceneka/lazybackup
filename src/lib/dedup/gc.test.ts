import { afterEach, describe, expect, test } from 'bun:test';
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { gcChunkStore } from './gc';
import { materializeChunkedArtifact } from './materialize';
import {
  MAX_MANIFEST_BYTES,
  chunkManifestName,
  serializeChunkManifest,
  type ChunkManifest,
} from './manifest';
import {
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  indexFileName,
  packFileName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
  type ChunkIndexEntry,
} from './pack-index';
import {
  createLocalChunkStore,
  type ChunkStore,
  type LocalChunkStore,
} from './store';

const tempDirs: string[] = [];
let manualPackCounter = 0;

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-gc-'));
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

function makeData(seed: number, size = 2 * 1024 * 1024): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  let pos = 0;
  while (pos < size) {
    const mode = next() % 3;
    if (mode === 0) {
      const len = Math.min(size - pos, 2048 + next() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = next();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 1024 + next() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + next());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 17 + seed) & 0xff;
    }
  }
  return out;
}

function manualManifest(
  chunks: string[],
  rawSize: number,
  contentSha256: string,
  archive: string,
  store = '.lazybackup-chunks'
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
    store,
    chunks,
    packs: [...new Set(chunks)].sort(),
    rawSize,
    contentSha256,
  };
}

async function writeManifest(
  store: LocalChunkStore,
  manifest: ChunkManifest,
  relPath = chunkManifestName(manifest.archive)
): Promise<void> {
  await store.putManifest(relPath, serializeChunkManifest(manifest));
}

async function writePack(
  store: LocalChunkStore,
  dir: string,
  blobs: Array<{ id: string; bytes: Buffer }>,
  options: { encryptedIndex?: boolean; recipient?: string } = {}
): Promise<{ packId: string; packSize: number }> {
  const packBytes = Buffer.concat(blobs.map((blob) => blob.bytes));
  const packId = sha256(packBytes);
  manualPackCounter += 1;
  const tempPath = path.join(dir, `manual-${manualPackCounter}.pack.tmp`);
  await fs.writeFile(tempPath, packBytes, { mode: 0o600 });
  await store.putPack(packId, tempPath);
  let offset = 0;
  const chunks: ChunkIndexEntry[] = blobs.map((blob) => {
    const entry: ChunkIndexEntry = [blob.id, offset, blob.bytes.length];
    offset += blob.bytes.length;
    return entry;
  });
  const index: ChunkIndex = {
    format: PACK_INDEX_FORMAT,
    version: PACK_INDEX_VERSION,
    pack: packId,
    packSize: packBytes.length,
    encryption: options.encryptedIndex ? 'age' : 'none',
    chunks,
  };
  let indexBytes: Uint8Array = serializeChunkIndex(index);
  if (options.encryptedIndex) {
    if (!options.recipient) throw new Error('recipient required');
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(options.recipient);
    indexBytes = await encrypter.encrypt(indexBytes);
  }
  await store.putIndex(indexFileName(packId, Boolean(options.encryptedIndex)), indexBytes);
  return { packId, packSize: packBytes.length };
}

async function writeOrphanPack(
  store: LocalChunkStore,
  dir: string,
  bytes: Buffer
): Promise<{ packId: string; packSize: number }> {
  const packId = sha256(bytes);
  manualPackCounter += 1;
  const tempPath = path.join(dir, `orphan-${manualPackCounter}.pack.tmp`);
  await fs.writeFile(tempPath, bytes, { mode: 0o600 });
  await store.putPack(packId, tempPath);
  return { packId, packSize: bytes.length };
}

async function backdateChunkStore(
  store: LocalChunkStore,
  olderThanMs: number
): Promise<void> {
  const old = new Date(Date.now() - olderThanMs);
  for (const dir of [store.packsDir, store.indexDir]) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile()) await fs.utimes(path.join(dir, entry.name), old, old);
    }
  }
}

function wrapStore(base: ChunkStore, overrides: Partial<ChunkStore>): ChunkStore {
  return {
    label: base.label,
    listPacks: (signal) => base.listPacks(signal),
    listIndexes: (signal) => base.listIndexes(signal),
    putPack: (packId, filePath, signal) => base.putPack(packId, filePath, signal),
    putIndex: (name, bytes, signal) => base.putIndex(name, bytes, signal),
    readIndex: (name, signal) => base.readIndex(name, signal),
    readPackRanges: (packId, ranges, signal) =>
      base.readPackRanges(packId, ranges, signal),
    deletePacks: (ids, signal) => base.deletePacks(ids, signal),
    deleteIndexes: (names, signal) => base.deleteIndexes(names, signal),
    putManifest: (relPath, bytes, signal) => base.putManifest(relPath, bytes, signal),
    readManifest: (relPath, signal) => base.readManifest(relPath, signal),
    listManifests: (signal) => base.listManifests(signal),
    sweepTemp: (olderThanMs, signal) => base.sweepTemp(olderThanMs, signal),
    dispose: () => base.dispose(),
    ...overrides,
  };
}

describe('gcChunkStore', () => {
  test('a corrupt or unreadable manifest skips GC without deleting anything', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const orphan = await writeOrphanPack(store, dir, Buffer.from('orphan-pack'));
    await fs.writeFile(path.join(baseDir, 'broken.chunks.json'), '{ not json');

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('broken.chunks.json');
    expect(result.deletedPacks).toBe(0);
    expect(result.deletedIndexes).toBe(0);
    expect(result.deletedBytes).toBe(0);
    expect((await store.listPacks()).map((p) => p.name)).toContain(orphan.packId);
  });

  test('A4 oversize manifest skips GC conservatively', async () => {
    const dir = await tempDir();
    const baseStore = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const orphan = await writeOrphanPack(baseStore, dir, Buffer.from('orphan'));
    const store = wrapStore(baseStore, {
      listManifests: async () => ['big.chunks.json'],
      readManifest: async () =>
        ({ byteLength: MAX_MANIFEST_BYTES + 1 }) as unknown as Uint8Array,
    });
    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('big.chunks.json');
    expect(result.reason).toMatch(/exceeds maximum size/i);
    expect((await baseStore.listPacks()).map((p) => p.name)).toContain(orphan.packId);
  });

  test('orphan packs are removed only after minAgeMs', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const oldPack = await writeOrphanPack(store, dir, Buffer.from('old-orphan-pack'));
    const freshPack = await writeOrphanPack(store, dir, Buffer.from('fresh-orphan-pack'));
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(
      path.join(store.packsDir, packFileName(oldPack.packId)),
      oldTime,
      oldTime
    );

    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(1);
    expect(result.deletedIndexes).toBe(0);
    expect(result.deletedBytes).toBe(oldPack.packSize);
    const remaining = await store.listPacks();
    expect(remaining.map((p) => p.name)).toEqual([freshPack.packId]);

    const resultZero = await gcChunkStore({ store, minAgeMs: 0 });
    expect(resultZero.skipped).toBe(false);
    expect(resultZero.deletedPacks).toBe(1);
    expect(await store.listPacks()).toEqual([]);
  });

  test('fully dead pack + its index are removed; a pack with any live chunk is kept', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });

    const rawX = Buffer.from('live-chunk-data');
    const blobX = gzipSync(rawX);
    const idX = sha256(rawX);
    const rawY = Buffer.from('dead-chunk-data');
    const blobY = gzipSync(rawY);
    const idY = sha256(rawY);
    const livePack = await writePack(store, dir, [
      { id: idX, bytes: blobX },
      { id: idY, bytes: blobY },
    ]);
    const rawDead = Buffer.from('fully-dead-data');
    const blobDead = gzipSync(rawDead);
    const idDead = sha256(rawDead);
    const deadPack = await writePack(store, dir, [{ id: idDead, bytes: blobDead }]);
    const manifest = manualManifest([idX], rawX.length, sha256(rawX), 'live.gz');
    await writeManifest(store, manifest);

    // Fresh dead pack is preserved by min age.
    const freshResult = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(freshResult.skipped).toBe(false);
    expect(freshResult.deletedPacks).toBe(0);
    expect(freshResult.deletedIndexes).toBe(0);
    expect((await store.listPacks()).map((p) => p.name).sort()).toEqual(
      [livePack.packId, deadPack.packId].sort()
    );

    await backdateChunkStore(store, 2 * 60 * 60 * 1000);
    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(1);
    expect(result.deletedIndexes).toBe(1);
    expect(result.deletedBytes).toBe(deadPack.packSize);
    expect(result.livePacks).toBe(1);
    expect(result.liveBytes).toBe(blobX.length);
    expect(result.deadBytes).toBe(blobY.length);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([livePack.packId]);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([
      indexFileName(livePack.packId, false),
    ]);

    // The kept pack's live chunk still materializes; its dead sibling stays in place.
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('live.gz'),
      outputDir: path.join(dir, 'out-live'),
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(rawX)).toBe(true);
  });

  test('duplicate location (same id in two packs) keeps exactly one canonical copy', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawX = Buffer.from('duplicate-live-chunk');
    const blobX = gzipSync(rawX);
    const idX = sha256(rawX);
    const rawY = Buffer.from('extra-padding-chunk');
    const blobY = gzipSync(rawY);
    const idY = sha256(rawY);

    const packA = await writePack(store, dir, [{ id: idX, bytes: blobX }]);
    const packB = await writePack(store, dir, [
      { id: idX, bytes: blobX },
      { id: idY, bytes: blobY },
    ]);
    expect(packA.packId).not.toBe(packB.packId);
    const canonical = packA.packId < packB.packId ? packA.packId : packB.packId;
    const other = canonical === packA.packId ? packB.packId : packA.packId;
    const manifest = manualManifest([idX], rawX.length, sha256(rawX), 'dup.gz');
    await writeManifest(store, manifest);

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(1);
    expect(result.deletedIndexes).toBe(1);
    expect(result.livePacks).toBe(1);
    expect(result.liveBytes).toBe(blobX.length);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([canonical]);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([
      indexFileName(canonical, false),
    ]);
    await expect(
      fs.stat(path.join(store.packsDir, packFileName(other)))
    ).rejects.toThrow();

    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('dup.gz'),
      outputDir: path.join(dir, 'out-dup'),
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(rawX)).toBe(true);
  });

  test('missing referenced chunk skips GC and deletes nothing', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawX = Buffer.from('missing-chunk-data');
    const blobX = gzipSync(rawX);
    const idX = sha256(rawX);
    const missingPack = await writePack(store, dir, [{ id: idX, bytes: blobX }]);
    // Remove only the pack (its index remains).
    await fs.rm(path.join(store.packsDir, packFileName(missingPack.packId)));
    const orphan = await writeOrphanPack(store, dir, Buffer.from('must-survive'));
    const manifest = manualManifest([idX], rawX.length, sha256(rawX), 'missing.gz');
    await writeManifest(store, manifest);

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toMatch(/referenced chunks missing/i);
    expect(result.reason).toContain(idX);
    expect(result.deletedPacks).toBe(0);
    expect(result.deletedIndexes).toBe(0);
    expect((await store.listPacks()).map((p) => p.name)).toContain(orphan.packId);
    expect((await store.listIndexes()).map((i) => i.name)).toContain(
      indexFileName(missingPack.packId, false)
    );
  });

  test('deletes indexes whose pack is missing after minAgeMs', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawX = Buffer.from('gone-pack-chunk');
    const blobX = gzipSync(rawX);
    const idX = sha256(rawX);
    const missingPack = await writePack(store, dir, [{ id: idX, bytes: blobX }]);
    await fs.rm(path.join(store.packsDir, packFileName(missingPack.packId)));
    const indexName = indexFileName(missingPack.packId, false);
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(store.indexDir, indexName), oldTime, oldTime);

    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(0);
    expect(result.deletedIndexes).toBe(1);
    expect(await store.listIndexes()).toEqual([]);
  });

  test('unreadable index skips GC with a clear reason', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const orphan = await writeOrphanPack(store, dir, Buffer.from('orphan-keep'));
    const badIndexName = indexFileName('b'.repeat(64), false);
    await store.putIndex(badIndexName, Buffer.from('{not json'));

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain(badIndexName);
    expect(result.reason).toMatch(/Failed to read\/parse chunk index/i);
    expect(result.deletedPacks).toBe(0);
    expect(result.deletedIndexes).toBe(0);
    expect((await store.listPacks()).map((p) => p.name)).toContain(orphan.packId);
    expect((await store.listIndexes()).map((i) => i.name)).toContain(badIndexName);
  });

  test('encrypted indexes without identities skip GC; identities resolve lazily and decrypt', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const rawX = Buffer.from('encrypted-index-live-chunk');
    // Blob can be arbitrary bytes for GC; ids are just manifest references.
    const blobX = Buffer.from('opaque-encrypted-blob-bytes');
    const idX = 'c'.repeat(64);
    const encryptedPack = await writePack(
      store,
      dir,
      [{ id: idX, bytes: blobX }],
      { encryptedIndex: true, recipient }
    );
    const orphan = await writeOrphanPack(store, dir, Buffer.from('orphan-encrypted'));
    const manifest = manualManifest([idX], rawX.length, sha256(rawX), 'enc.gz');
    await writeManifest(store, manifest);

    const noIdentities = await gcChunkStore({ store, minAgeMs: 0 });
    expect(noIdentities.skipped).toBe(true);
    expect(noIdentities.reason).toMatch(/identities/i);
    expect((await store.listPacks()).map((p) => p.name).sort()).toEqual(
      [encryptedPack.packId, orphan.packId].sort()
    );

    let providerCalls = 0;
    const noneProvider = await gcChunkStore({
      store,
      minAgeMs: 0,
      identities: async () => {
        providerCalls += 1;
        return null;
      },
    });
    expect(noneProvider.skipped).toBe(true);
    expect(noneProvider.reason).toMatch(/identities/i);
    expect(providerCalls).toBe(1);

    const withIdentities = await gcChunkStore({
      store,
      minAgeMs: 0,
      identities: async () => {
        providerCalls += 1;
        return [identity];
      },
    });
    expect(withIdentities.skipped).toBe(false);
    expect(withIdentities.livePacks).toBe(1);
    expect(withIdentities.liveBytes).toBe(blobX.length);
    // The encrypted pack has a live chunk, so the orphan pack is the only deletion.
    expect(withIdentities.deletedPacks).toBe(1);
    expect(withIdentities.deletedIndexes).toBe(0);
    expect(withIdentities.deletedBytes).toBe(orphan.packSize);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([encryptedPack.packId]);
    expect(providerCalls).toBe(2);

    // Plain-only stores never resolve identities at all.
    const dir2 = await tempDir();
    const plainStore = createLocalChunkStore({ baseDir: path.join(dir2, 'dest') });
    const plainPack = await writePack(plainStore, dir2, [
      { id: idX, bytes: blobX },
    ]);
    const plainManifest = manualManifest([idX], rawX.length, sha256(rawX), 'plain.gz');
    await writeManifest(plainStore, plainManifest);
    let lazyCalls = 0;
    const plainResult = await gcChunkStore({
      store: plainStore,
      minAgeMs: 0,
      identities: async () => {
        lazyCalls += 1;
        return null;
      },
    });
    expect(plainResult.skipped).toBe(false);
    expect(lazyCalls).toBe(0);
    expect(plainResult.livePacks).toBe(1);
    expect((await plainStore.listPacks()).map((p) => p.name)).toEqual([plainPack.packId]);
  });

  test('ignores manifests whose store field points outside this store', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store: LocalChunkStore = createLocalChunkStore({ baseDir });
    const raw = Buffer.from('foreign-chunk-data');
    const blob = gzipSync(raw);
    const foreignId = sha256(raw);
    const pack = await writePack(store, dir, [{ id: foreignId, bytes: blob }]);
    const manifest = manualManifest(
      [foreignId],
      10,
      'a'.repeat(64),
      'foreign.gz',
      '../.lazybackup-chunks'
    );
    await writeManifest(store, manifest);

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(1);
    expect(result.deletedIndexes).toBe(1);
    expect(result.livePacks).toBe(0);
    expect(result.liveBytes).toBe(0);
    expect(await store.listPacks()).toEqual([]);
  });

  test('repacks a >50 percent dead pack into a compact pack as-is', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawA = Buffer.from('live chunk alpha '.repeat(50));
    const rawB = Buffer.from('live chunk beta '.repeat(40));
    const blobA = gzipSync(rawA);
    const blobB = gzipSync(rawB);
    const idA = sha256(rawA);
    const idB = sha256(rawB);
    const deadBlobs = [0, 1, 2, 3, 4, 5].map((i) =>
      Buffer.alloc(50_000, 20 + i)
    );
    const oldPack = await writePack(store, dir, [
      { id: idA, bytes: blobA },
      { id: idB, bytes: blobB },
      ...deadBlobs.map((bytes, i) => ({
        id: sha256(Buffer.from(`dead-${i}`)),
        bytes,
      })),
    ]);
    const raw = Buffer.concat([rawA, rawB]);
    await writeManifest(
      store,
      manualManifest([idA, idB], raw.length, sha256(raw), 'repack.gz')
    );
    let recipientCalls = 0;

    const result = await gcChunkStore({
      store,
      minAgeMs: 0,
      recipients: async () => {
        recipientCalls += 1;
        return ['age1unused'];
      },
    });
    expect(result.skipped).toBe(false);
    expect(result.deletedPacks).toBe(0);
    expect(result.deletedIndexes).toBe(0);
    expect(result.repackedPacks).toBe(1);
    expect(result.repackWrittenPacks).toBe(1);
    expect(result.repackedBytes).toBe(blobA.length + blobB.length);
    expect(result.livePacks).toBe(1);
    expect(result.liveBytes).toBe(blobA.length + blobB.length);
    expect(result.deadBytes).toBe(0);
    expect(result.repackSkippedReason).toBeUndefined();
    expect(recipientCalls).toBe(0);

    const remainingPacks = await store.listPacks();
    expect(remainingPacks).toHaveLength(1);
    expect(remainingPacks[0]!.name).not.toBe(oldPack.packId);
    expect(remainingPacks[0]!.size).toBe(blobA.length + blobB.length);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([
      indexFileName(remainingPacks[0]!.name, false),
    ]);
    await expect(
      fs.stat(path.join(store.packsDir, packFileName(oldPack.packId)))
    ).rejects.toThrow();
    const index = parseChunkIndex(
      await store.readIndex(indexFileName(remainingPacks[0]!.name, false)),
      { packId: remainingPacks[0]!.name, encryption: 'none' }
    );
    expect(index.chunks.map(([id]) => id).sort()).toEqual([idA, idB].sort());

    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('repack.gz'),
      outputDir: path.join(dir, 'out-repack'),
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(raw)).toBe(true);
  });

  test('repack:false disables repack while deletions still apply', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const raw = Buffer.from('live chunk '.repeat(60));
    const id = sha256(raw);
    const oldPack = await writePack(store, dir, [
      { id, bytes: gzipSync(raw) },
      { id: 'd'.repeat(64), bytes: Buffer.alloc(10_000, 1) },
    ]);
    await writeManifest(
      store,
      manualManifest([id], raw.length, sha256(raw), 'no-repack.gz')
    );

    const result = await gcChunkStore({ store, minAgeMs: 0, repack: false });
    expect(result.skipped).toBe(false);
    expect(result.repackedPacks).toBe(0);
    expect(result.repackWrittenPacks).toBe(0);
    expect(result.repackedBytes).toBe(0);
    expect(result.repackSkippedReason).toBeUndefined();
    expect((await store.listPacks()).map((p) => p.name)).toEqual([oldPack.packId]);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([
      indexFileName(oldPack.packId, false),
    ]);
  });

  test('consolidates at least 8 small packs of the same mode; 7 are left alone', async () => {
    for (const count of [8, 7]) {
      const dir = await tempDir();
      const baseDir = path.join(dir, 'dest');
      const store = createLocalChunkStore({ baseDir });
      const raws: Buffer[] = [];
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const raw = Buffer.from(`small-pack-chunk-${i}-${'x'.repeat(i * 3)}`);
        const id = sha256(raw);
        raws.push(raw);
        ids.push(id);
        await writePack(store, dir, [{ id, bytes: gzipSync(raw) }]);
      }
      const raw = Buffer.concat(raws);
      await writeManifest(
        store,
        manualManifest(ids, raw.length, sha256(raw), 'small-packs.gz')
      );
      const result = await gcChunkStore({
        store,
        minAgeMs: 0,
        packTargetBytes: 4096,
      });
      expect(result.skipped).toBe(false);
      if (count === 8) {
        expect(result.repackedPacks).toBe(8);
        expect(result.repackWrittenPacks).toBe(1);
        expect((await store.listPacks())).toHaveLength(1);
        const materialized = await materializeChunkedArtifact({
          store,
          manifestRelPath: chunkManifestName('small-packs.gz'),
          outputDir: path.join(dir, 'out-small-8'),
        });
        expect(
          gunzipSync(await fs.readFile(materialized.localPath)).equals(raw)
        ).toBe(true);
      } else {
        expect(result.repackedPacks).toBe(0);
        expect(result.repackWrittenPacks).toBe(0);
        expect((await store.listPacks())).toHaveLength(7);
      }
    }
  });

  test('repackMaxReadBytes bounds how much repack moves per run', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawA = Buffer.from('budget chunk A '.repeat(40));
    const rawB = Buffer.from('budget chunk B '.repeat(40));
    const blobA = gzipSync(rawA);
    const blobB = gzipSync(rawB);
    const idA = sha256(rawA);
    const idB = sha256(rawB);
    const packA = await writePack(store, dir, [
      { id: idA, bytes: blobA },
      { id: sha256(Buffer.from('deadA')), bytes: Buffer.alloc(30_000, 3) },
    ]);
    const packB = await writePack(store, dir, [
      { id: idB, bytes: blobB },
      { id: sha256(Buffer.from('deadB')), bytes: Buffer.alloc(30_000, 4) },
    ]);
    const raw = Buffer.concat([rawA, rawB]);
    await writeManifest(
      store,
      manualManifest([idA, idB], raw.length, sha256(raw), 'budget.gz')
    );
    const budget = Math.max(blobA.length, blobB.length);

    const first = await gcChunkStore({
      store,
      minAgeMs: 0,
      repackMaxReadBytes: budget,
    });
    expect(first.skipped).toBe(false);
    expect(first.repackedPacks).toBe(1);
    expect(first.repackWrittenPacks).toBe(1);
    expect(first.repackedBytes).toBeLessThanOrEqual(budget);
    const afterFirst = (await store.listPacks()).map((p) => p.name);
    expect(afterFirst).toHaveLength(2);
    expect(
      afterFirst.includes(packA.packId) || afterFirst.includes(packB.packId)
    ).toBe(true);

    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('budget.gz'),
      outputDir: path.join(dir, 'out-budget'),
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(raw)).toBe(
      true
    );

    const second = await gcChunkStore({ store, minAgeMs: 0, repackMaxReadBytes: budget });
    expect(second.skipped).toBe(false);
    expect(second.repackedPacks).toBe(1);
    const afterSecond = (await store.listPacks()).map((p) => p.name).sort();
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond).not.toContain(packA.packId);
    expect(afterSecond).not.toContain(packB.packId);
  });

  test('encrypted repack uses recipients for new indexes; missing recipients skips only repack', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const rawChunk = Buffer.from('encrypted live chunk data');
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(recipient);
    const blob = Buffer.from(await encrypter.encrypt(gzipSync(rawChunk)));
    const id = 'e'.repeat(64);
    const oldPack = await writePack(
      store,
      dir,
      [
        { id, bytes: blob },
        { id: 'f'.repeat(64), bytes: Buffer.alloc(20_000, 9) },
      ],
      { encryptedIndex: true, recipient }
    );
    await writeManifest(
      store,
      manualManifest([id], 10, sha256(Buffer.from('x')), 'enc-repack.gz')
    );
    const orphan = await writeOrphanPack(store, dir, Buffer.from('old-orphan'));

    const skipped = await gcChunkStore({
      store,
      minAgeMs: 0,
      identities: [identity],
      recipients: async () => null,
    });
    expect(skipped.skipped).toBe(false);
    expect(skipped.deletedPacks).toBe(1);
    expect(skipped.deletedBytes).toBe(orphan.packSize);
    expect(skipped.repackedPacks).toBe(0);
    expect(skipped.repackSkippedReason).toMatch(/recipients/i);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([oldPack.packId]);

    let recipientCalls = 0;
    const repacked = await gcChunkStore({
      store,
      minAgeMs: 0,
      identities: [identity],
      recipients: async () => {
        recipientCalls += 1;
        return [recipient];
      },
    });
    expect(repacked.skipped).toBe(false);
    expect(repacked.repackedPacks).toBe(1);
    expect(repacked.repackWrittenPacks).toBe(1);
    expect(repacked.repackedBytes).toBe(blob.length);
    expect(repacked.repackSkippedReason).toBeUndefined();
    expect(recipientCalls).toBe(1);
    const packs = await store.listPacks();
    expect(packs).toHaveLength(1);
    expect(packs[0]!.name).not.toBe(oldPack.packId);
    const indexes = await store.listIndexes();
    expect(indexes.map((i) => i.name)).toEqual([
      indexFileName(packs[0]!.name, true),
    ]);
    const encIndexBytes = await store.readIndex(indexes[0]!.name);
    expect(Buffer.from(encIndexBytes).toString('utf8').startsWith('age-encryption.org/v1')).toBe(
      true
    );
    const decrypter = new age.Decrypter();
    decrypter.addIdentity(identity);
    const plainIndex = Buffer.from(await decrypter.decrypt(encIndexBytes));
    const index = parseChunkIndex(plainIndex, {
      packId: packs[0]!.name,
      encryption: 'age',
    });
    expect(index.chunks).toEqual([[id, 0, blob.length]]);
    const copied = await store.readPackRanges(packs[0]!.name, [
      { offset: 0, length: blob.length },
    ]);
    expect(Buffer.from(copied[0]!)).toEqual(blob);
  });

  test('crash after new index upload leaves both copies; next GC converges without data loss', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const raw = Buffer.from('crash-safety live chunk '.repeat(60));
    const blob = gzipSync(raw);
    const id = sha256(raw);
    const oldPack = await writePack(store, dir, [
      { id, bytes: blob },
      { id: '9'.repeat(64), bytes: Buffer.alloc(40_000, 7) },
    ]);
    await writeManifest(
      store,
      manualManifest([id], raw.length, sha256(raw), 'crash.gz')
    );

    const crashingStore = wrapStore(store, {
      deleteIndexes: async () => {
        throw new Error('simulated crash after new index upload');
      },
    });
    const crashed = await gcChunkStore({ store: crashingStore, minAgeMs: 0 });
    expect(crashed.skipped).toBe(false);
    expect(crashed.repackSkippedReason).toMatch(/simulated crash/);
    expect(crashed.repackedPacks).toBe(0);

    const packsAfterCrash = (await store.listPacks()).map((p) => p.name).sort();
    expect(packsAfterCrash).toHaveLength(2);
    expect(packsAfterCrash).toContain(oldPack.packId);
    expect((await store.listIndexes())).toHaveLength(2);
    // Nothing is lost while the same chunk id is indexed in two packs.
    const beforeConverge = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('crash.gz'),
      outputDir: path.join(dir, 'out-before-converge'),
    });
    expect(
      gunzipSync(await fs.readFile(beforeConverge.localPath)).equals(raw)
    ).toBe(true);
    for (const packId of packsAfterCrash) {
      const content = await store.readPackRanges(packId, [
        { offset: 0, length: blob.length },
      ]);
      expect(Buffer.from(content[0]!)).toEqual(blob);
    }

    const converged = await gcChunkStore({ store, minAgeMs: 0 });
    expect(converged.skipped).toBe(false);
    const packsAfter = await store.listPacks();
    expect(packsAfter).toHaveLength(1);
    expect(packsAfter[0]!.size).toBe(blob.length);
    expect((await store.listIndexes())).toHaveLength(1);
    const after = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('crash.gz'),
      outputDir: path.join(dir, 'out-after-converge'),
    });
    expect(gunzipSync(await fs.readFile(after.localPath)).equals(raw)).toBe(true);
  });

  test('a corrupt blob stops the whole repack, nothing is retired and a deep Verify is asked for', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawGood = Buffer.from('healthy live chunk '.repeat(300));
    const goodBlob = gzipSync(rawGood);
    const goodId = sha256(rawGood);
    const badRaw = Buffer.from('corrupt live chunk payload');
    const badId = sha256(badRaw);
    const badBlob = Buffer.from('this is not a gzip member');
    const deadBlob = Buffer.alloc(20_000, 7);
    const corruptPack = await writePack(store, dir, [
      { id: badId, bytes: badBlob },
      { id: sha256(Buffer.from('dead-big')), bytes: deadBlob },
    ]);
    const healthyPack = await writePack(store, dir, [
      { id: goodId, bytes: goodBlob },
      { id: sha256(Buffer.from('dead-small')), bytes: deadBlob },
    ]);
    const raw = Buffer.concat([rawGood, badRaw]);
    await writeManifest(
      store,
      manualManifest([goodId, badId], raw.length, sha256(raw), 'corrupt-repack.gz')
    );
    const corruptPackPath = path.join(store.packsDir, packFileName(corruptPack.packId));
    const corruptIndexName = indexFileName(corruptPack.packId, false);
    const beforePack = await fs.readFile(corruptPackPath);
    const beforeIndex = await store.readIndex(corruptIndexName);

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.repackedPacks).toBe(0);
    expect(result.repackWrittenPacks).toBe(0);
    expect(result.repackSkippedReason).toContain(packFileName(corruptPack.packId));
    expect(result.repackSkippedReason).toMatch(/deep Verify/i);
    expect((await store.listPacks()).map((pack) => pack.name).sort()).toEqual(
      [healthyPack.packId, corruptPack.packId].sort()
    );
    expect((await store.listIndexes()).map((index) => index.name)).toContain(
      corruptIndexName
    );
    expect((await fs.readFile(corruptPackPath)).equals(beforePack)).toBe(true);
    expect(Buffer.from(await store.readIndex(corruptIndexName)).equals(beforeIndex)).toBe(true);
  });

  test('stale temp files in packs/index are swept by GC', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await store.listPacks();
    await store.listIndexes();
    await fs.mkdir(store.packsDir, { recursive: true });
    await fs.mkdir(store.indexDir, { recursive: true });
    const oldTmp = path.join(store.packsDir, '.tmp-old-gc');
    const freshTmp = path.join(store.indexDir, '.tmp-fresh-gc');
    await fs.writeFile(oldTmp, 'old');
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(oldTmp, oldTime, oldTime);
    await fs.writeFile(freshTmp, 'fresh');

    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    await expect(fs.stat(oldTmp)).rejects.toThrow();
    await expect(fs.stat(freshTmp)).resolves.toBeTruthy();
  });
});

describe('isMergeableSmallPack', () => {
  test('never classifies a pack that hit MAX_INDEX_ENTRIES as a small mergeable pack', async () => {
    const { isMergeableSmallPack } = await import('./gc');
    const { MAX_INDEX_ENTRIES } = await import('./pack-index');
    expect(
      isMergeableSmallPack({ packSize: 1024, chunkCount: 4, packTargetBytes: 16 * 1024 })
    ).toBe(true);
    expect(
      isMergeableSmallPack({
        packSize: 1024,
        chunkCount: MAX_INDEX_ENTRIES - 1,
        packTargetBytes: 16 * 1024,
      })
    ).toBe(true);
    expect(
      isMergeableSmallPack({
        packSize: 1024,
        chunkCount: MAX_INDEX_ENTRIES,
        packTargetBytes: 16 * 1024,
      })
    ).toBe(false);
    expect(
      isMergeableSmallPack({
        packSize: 8 * 1024,
        chunkCount: 4,
        packTargetBytes: 16 * 1024,
      })
    ).toBe(false);
  });
});

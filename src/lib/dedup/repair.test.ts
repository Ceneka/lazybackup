import { afterEach, describe, expect, test } from 'bun:test';
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { deriveChunkKey } from './chunk-id';
import { createIndexCachedChunkStore } from './index-cache';
import { landChunkedArtifact } from './land';
import { materializeChunkedArtifact } from './materialize';
import {
  chunkManifestName,
  serializeChunkManifest,
  type ChunkManifest,
} from './manifest';
import {
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  indexFileName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
  type ChunkIndexEntry,
} from './pack-index';
import { repairChunkStore } from './repair';
import {
  createLocalChunkStore,
  type ChunkStore,
  type LocalChunkStore,
} from './store';
import { verifyChunkStore } from './verify';

const tempDirs: string[] = [];
let manualPackCounter = 0;

async function tempDir(prefix = 'lazybackup-repair-test-'): Promise<string> {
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

function makeData(size: number, seed = 7): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  for (let i = 0; i < size; i += 1) {
    out[i] = i % 5 === 0 ? 0 : next();
  }
  return out;
}

async function gzipToFile(data: Buffer, dir: string, name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, gzipSync(data, { level: 6 }));
  return filePath;
}

async function packFiles(store: LocalChunkStore): Promise<string[]> {
  return (await store.listPacks()).map((info) => info.name).sort();
}

async function indexFiles(store: LocalChunkStore): Promise<string[]> {
  return (await store.listIndexes()).map((info) => info.name).sort();
}

async function readIndexChunks(
  store: LocalChunkStore,
  indexName: string,
  identity?: string
): Promise<ChunkIndex> {
  let bytes: Uint8Array = await store.readIndex(indexName);
  const encrypted = indexName.endsWith('.idx.age');
  const packId = packIdFromIndexName(indexName);
  if (encrypted) {
    const decrypter = new age.Decrypter();
    decrypter.addIdentity(identity!);
    bytes = Buffer.from(await decrypter.decrypt(bytes));
  }
  return parseChunkIndex(bytes, {
    packId,
    encryption: encrypted ? 'age' : 'none',
  });
}

function packIdFromIndexName(name: string): string {
  return name.replace(/\.idx(\.age)?$/, '');
}

async function materializeAndRead(
  store: LocalChunkStore,
  manifestRelPath: string,
  outputDir: string,
  identities?: string[]
): Promise<Buffer> {
  const materialized = await materializeChunkedArtifact({
    store,
    manifestRelPath,
    outputDir,
    identities,
  });
  return gunzipSync(await fs.readFile(materialized.localPath));
}

async function writeManualPack(
  store: LocalChunkStore,
  dir: string,
  blobs: Array<{ id: string; bytes: Buffer }>
): Promise<{ packId: string; packBytes: Buffer; indexName: string }> {
  const packBytes = Buffer.concat(blobs.map((blob) => blob.bytes));
  const packId = sha256(packBytes);
  manualPackCounter += 1;
  const tempPath = path.join(dir, `manual-pack-${manualPackCounter}.tmp`);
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
    encryption: 'none',
    chunks,
  };
  const indexName = indexFileName(packId, false);
  await store.putIndex(indexName, serializeChunkIndex(index));
  return { packId, packBytes, indexName };
}

async function writeManualManifest(
  store: LocalChunkStore,
  archiveName: string,
  chunks: string[],
  rawSize: number,
  contentSha256: string
): Promise<string> {
  const manifest: ChunkManifest = {
    format: 'lazybackup-chunks',
    version: 2,
    createdAt: new Date().toISOString(),
    archive: archiveName,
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
  const relPath = chunkManifestName(archiveName);
  await store.putManifest(relPath, serializeChunkManifest(manifest));
  return relPath;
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

const emptyDamage = {
  packs: [] as string[],
  indexes: [] as string[],
  truncated: false,
  manifests: [] as Array<{ relPath: string; missingChunks: number; damagedChunks: number }>,
};

async function runFullLoop(encrypted: boolean): Promise<void> {
  const dir = await tempDir();
  const baseDir = path.join(dir, 'dest');
  const store = createLocalChunkStore({ baseDir });
  const data = makeData(1500 * 1024, 41);
  const sourcePath = await gzipToFile(data, dir, 'data.sql.gz');
  const archiveName = 'data.sql.gz';
  const firstManifestRel = chunkManifestName(archiveName);
  const secondManifestRel = `2026-12-20_03-00-00/${chunkManifestName(archiveName)}`;
  const thirdManifestRel = `2026-12-20_04-00-00/${chunkManifestName(archiveName)}`;

  const key = encrypted ? await generateAgeKeyPair() : null;
  const chunkKey = key
    ? deriveChunkKey(key.identity, 'repair-full-loop', [key.recipient])
    : null;
  const identities = key ? [key.identity] : undefined;
  const encryption = key
    ? { recipients: [key.recipient], chunkKey: chunkKey! }
    : null;

  const first = await landChunkedArtifact({
    localFilePath: sourcePath,
    archiveName,
    store,
    manifestRelPath: firstManifestRel,
    encryption,
    identities,
    packTargetBytes: 4 * 1024 * 1024,
  });
  expect(first.stats.packsWritten).toBe(1);
  const packs = await packFiles(store);
  expect(packs).toHaveLength(1);
  const packId = packs[0]!;
  const indexName = indexFileName(packId, encrypted);
  const index = await readIndexChunks(store, indexName, key?.identity);
  expect(index.chunks.length).toBeGreaterThanOrEqual(2);

  const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
  const packBytes = await fs.readFile(packPath);
  const targetEntry = index.chunks[Math.floor(index.chunks.length / 2)]!;
  const badChunkId = targetEntry[0];
  packBytes[targetEntry[1] + Math.floor(targetEntry[2] / 2)]! ^= 0x01;
  await fs.writeFile(packPath, packBytes);

  const second = await landChunkedArtifact({
    localFilePath: sourcePath,
    archiveName,
    store,
    manifestRelPath: secondManifestRel,
    encryption,
    identities,
    packTargetBytes: 4 * 1024 * 1024,
  });
  expect(second.stats.newChunks).toBe(0);
  expect(second.stats.packsWritten).toBe(0);

  const firstManifest = JSON.parse(
    await fs.readFile(path.join(baseDir, firstManifestRel), 'utf8')
  ) as { chunks: string[] };
  const badOccurrences = firstManifest.chunks.filter((id) => id === badChunkId).length;
  expect(badOccurrences).toBeGreaterThanOrEqual(1);

  const deep = await verifyChunkStore({
    store,
    identities,
    readData: true,
  });
  expect(deep.ok).toBe(false);
  expect(deep.damage.packs).toEqual([packId]);
  expect(deep.damage.indexes).toEqual([]);
  expect(deep.damage.truncated).toBe(false);
  expect(deep.damage.manifests).toEqual(
    [firstManifestRel, secondManifestRel]
      .sort()
      .map((relPath) => ({
        relPath,
        missingChunks: 0,
        damagedChunks: badOccurrences,
      }))
  );
  expect(
    deep.issues.filter((issue) => issue.object === packId).map((issue) => issue.code)
  ).toEqual(['pack-corrupt']);

  const logLines: string[] = [];
  const repaired = await repairChunkStore({
    store,
    identities,
    recipients: key ? [key.recipient] : undefined,
    packIds: deep.damage.packs,
    indexNames: deep.damage.indexes,
    onLog: (line) => logLines.push(line),
  });
  expect(repaired.checkedPacks).toBe(1);
  expect(repaired.healthyPacks).toEqual([]);
  expect(repaired.retiredPacks).toEqual([packId]);
  expect(repaired.retiredIndexes).toEqual([indexName]);
  expect(repaired.salvagedChunks).toBe(index.chunks.length - 1);
  expect(repaired.writtenPacks).toBe(1);
  expect(repaired.lostChunks).toBe(1);
  expect(repaired.skipped).toEqual([]);

  const quick = await verifyChunkStore({ store, identities });
  expect(quick.ok).toBe(false);
  expect(quick.chunks.missing).toBe(1);
  expect(quick.issues.find((issue) => issue.code === 'chunk-missing')?.count).toBe(1);
  expect(quick.damage.packs).toEqual([]);
  expect(quick.damage.indexes).toEqual([]);
  expect(quick.damage.manifests).toEqual(
    [firstManifestRel, secondManifestRel]
      .sort()
      .map((relPath) => ({
        relPath,
        missingChunks: badOccurrences,
        damagedChunks: 0,
      }))
  );

  const third = await landChunkedArtifact({
    localFilePath: sourcePath,
    archiveName,
    store,
    manifestRelPath: thirdManifestRel,
    encryption,
    identities,
    packTargetBytes: 4 * 1024 * 1024,
  });
  expect(third.stats.newChunks).toBe(1);
  expect(third.stats.packsWritten).toBe(1);

  const clean = await verifyChunkStore({ store, identities, readData: true });
  expect(clean.ok).toBe(true);
  expect(clean.errorCount).toBe(0);
  expect(clean.damage).toEqual(emptyDamage);

  const oldRaw = await materializeAndRead(
    store,
    firstManifestRel,
    path.join(dir, 'out-old'),
    identities
  );
  expect(oldRaw.equals(data)).toBe(true);
  const newRaw = await materializeAndRead(
    store,
    thirdManifestRel,
    path.join(dir, 'out-new'),
    identities
  );
  expect(newRaw.equals(data)).toBe(true);
}

describe('repairChunkStore', () => {
  test('full loop on a plain store: damage, reuse, verify, repair, re-land, restore both manifests', async () => {
    await runFullLoop(false);
  });

  test('full loop on an encrypted store: damage, reuse, verify, repair, re-land, restore both manifests', async () => {
    await runFullLoop(true);
  });

  test('truncated pack: healthy prefix is salvaged, lost chunks are reported, re-land heals', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(900 * 1024, 43);
    const sourcePath = await gzipToFile(data, dir, 'data.sql.gz');
    const archiveName = 'data.sql.gz';
    const landed = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: chunkManifestName(archiveName),
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    const [packId] = await packFiles(store);
    expect(packId).toBeTruthy();
    const indexName = indexFileName(packId!, false);
    const index = await readIndexChunks(store, indexName);
    expect(index.chunks.length).toBeGreaterThanOrEqual(2);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const bytes = await fs.readFile(packPath);
    const firstEntry = index.chunks[0]!;
    const truncatedLength = firstEntry[1] + firstEntry[2];
    expect(truncatedLength).toBeLessThan(bytes.length);
    await fs.writeFile(packPath, bytes.subarray(0, truncatedLength));

    const verified = await verifyChunkStore({ store });
    expect(verified.ok).toBe(false);
    expect(verified.damage.packs).toContain(packId!);
    expect(verified.damage.indexes).toEqual([]);
    expect(verified.issues.some((issue) => issue.code === 'index-invalid')).toBe(true);

    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.ok).toBe(false);
    expect(deep.damage.packs).toContain(packId!);

    const repaired = await repairChunkStore({
      store,
      packIds: deep.damage.packs,
      indexNames: deep.damage.indexes,
    });
    expect(repaired.retiredPacks).toEqual([packId!]);
    expect(repaired.retiredIndexes).toEqual([indexName]);
    expect(repaired.salvagedChunks).toBe(1);
    expect(repaired.lostChunks).toBe(index.chunks.length - 1);
    expect(repaired.writtenPacks).toBe(1);
    expect(repaired.skipped).toEqual([]);

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(false);
    expect(quick.chunks.missing).toBe(index.chunks.length - 1);
    expect(quick.damage.manifests[0]?.missingChunks).toBe(index.chunks.length - 1);

    const secondManifestRel = `2026-12-21_01-00-00/${chunkManifestName(archiveName)}`;
    const second = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: secondManifestRel,
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    expect(second.stats.newChunks).toBe(index.chunks.length - 1);
    const clean = await verifyChunkStore({ store, readData: true });
    expect(clean.ok).toBe(true);
    expect(clean.damage).toEqual(emptyDamage);
    expect(
      (await materializeAndRead(store, landed.manifestRelPath, path.join(dir, 'out1'))).equals(
        data
      )
    ).toBe(true);
    expect(
      (await materializeAndRead(store, secondManifestRel, path.join(dir, 'out2'))).equals(
        data
      )
    ).toBe(true);
  });

  test('healthy chunks also present elsewhere: nothing is salvaged and nothing is lost', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const rawA = Buffer.from('chunk A data '.repeat(100));
    const rawB = Buffer.from('chunk B data '.repeat(100));
    const blobA = gzipSync(rawA);
    const blobB = gzipSync(rawB);
    const idA = sha256(rawA);
    const idB = sha256(rawB);
    const healthyPack = await writeManualPack(store, dir, [
      { id: idA, bytes: blobA },
      { id: idB, bytes: blobB },
    ]);
    const corruptBlobA = Buffer.from(blobA);
    corruptBlobA[Math.floor(corruptBlobA.length / 2)]! ^= 0x01;
    const damagedPack = await writeManualPack(store, dir, [
      { id: idA, bytes: corruptBlobA },
      { id: idB, bytes: blobB },
    ]);
    expect(damagedPack.packId).not.toBe(healthyPack.packId);
    const manifestRel = await writeManualManifest(
      store,
      'shared.sql.gz',
      [idA, idB],
      rawA.length + rawB.length,
      sha256(Buffer.concat([rawA, rawB]))
    );

    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.ok).toBe(false);
    expect(deep.damage.packs).toContain(damagedPack.packId);

    const repaired = await repairChunkStore({
      store,
      packIds: [damagedPack.packId],
      indexNames: [],
    });
    expect(repaired.checkedPacks).toBe(1);
    expect(repaired.retiredPacks).toEqual([damagedPack.packId]);
    expect(repaired.retiredIndexes).toEqual([damagedPack.indexName]);
    expect(repaired.salvagedChunks).toBe(0);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.lostChunks).toBe(0);
    expect(repaired.skipped).toEqual([]);
    expect(await indexFiles(store)).toEqual([healthyPack.indexName]);

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(true);
    const materialized = await materializeAndRead(store, manifestRel, path.join(dir, 'out'));
    expect(materialized.equals(Buffer.concat([rawA, rawB]))).toBe(true);
  });

  test('healthy candidates and transient read failures stay untouched', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(120 * 1024, 47);
    const sourcePath = await gzipToFile(data, dir, 'healthy.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'healthy.sql.gz',
      store,
      manifestRelPath: chunkManifestName('healthy.sql.gz'),
      encryption: null,
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, false);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const before = {
      pack: await fs.readFile(packPath),
      index: await store.readIndex(indexName),
    };

    const repaired = await repairChunkStore({
      store,
      packIds: [packId!],
      indexNames: [indexName],
    });
    expect(repaired.checkedPacks).toBe(1);
    expect(repaired.healthyPacks).toEqual([packId!]);
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([]);
    expect(repaired.salvagedChunks).toBe(0);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.lostChunks).toBe(0);
    expect(repaired.skipped).toEqual([]);
    expect((await fs.readFile(packPath)).equals(before.pack)).toBe(true);
    expect(Buffer.from(await store.readIndex(indexName)).equals(before.index)).toBe(true);

    // First full pack read returns a flipped byte (transient flake), second is good.
    let reads = 0;
    const flaky = wrapStore(store, {
      readPackRanges: async (id, ranges, signal) => {
        const result = await store.readPackRanges(id, ranges, signal);
        if (id === packId) {
          reads += 1;
          if (reads === 1) {
            const copy = Buffer.from(result[0]!);
            copy[0]! ^= 0x01;
            return [copy];
          }
        }
        return result;
      },
    });
    const transient = await repairChunkStore({
      store: flaky,
      packIds: [packId!],
      indexNames: [],
    });
    expect(transient.healthyPacks).toEqual([packId!]);
    expect(transient.retiredPacks).toEqual([]);
    expect(transient.skipped).toEqual([]);
    expect((await fs.readFile(packPath)).equals(before.pack)).toBe(true);
  });

  test('re-landing a pack whose id equals the retired damaged pack replaces the bad file', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(40 * 1024, 53);
    const sourcePath = await gzipToFile(data, dir, 'single.sql.gz');
    const archiveName = 'single.sql.gz';
    const first = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: chunkManifestName(archiveName),
      encryption: null,
    });
    const [packId] = await packFiles(store);
    expect(packId).toBeTruthy();
    const indexName = indexFileName(packId!, false);
    const index = await readIndexChunks(store, indexName);
    expect(index.chunks).toHaveLength(1);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const bytes = await fs.readFile(packPath);
    const entry = index.chunks[0]!;
    bytes[entry[1] + Math.floor(entry[2] / 2)]! ^= 0x01;
    await fs.writeFile(packPath, bytes);

    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.damage.packs).toEqual([packId!]);
    const repaired = await repairChunkStore({
      store,
      packIds: deep.damage.packs,
      indexNames: deep.damage.indexes,
    });
    expect(repaired.retiredPacks).toEqual([packId!]);
    expect(repaired.retiredIndexes).toEqual([indexName]);
    expect(repaired.lostChunks).toBe(1);
    expect(repaired.writtenPacks).toBe(0);
    expect(await indexFiles(store)).toEqual([]);
    // The damaged pack is kept as an orphan.
    expect(sha256(await fs.readFile(packPath))).not.toBe(packId);

    const secondManifestRel = `2026-12-22_01-00-00/${chunkManifestName(archiveName)}`;
    const second = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: secondManifestRel,
      encryption: null,
    });
    expect(second.stats.newChunks).toBe(1);
    expect(second.stats.packsWritten).toBe(1);
    expect(await packFiles(store)).toEqual([packId!]);
    expect(sha256(await fs.readFile(packPath))).toBe(packId);
    const clean = await verifyChunkStore({ store, readData: true });
    expect(clean.ok).toBe(true);
    expect(clean.damage).toEqual(emptyDamage);
    expect(
      (await materializeAndRead(store, first.manifestRelPath, path.join(dir, 'out-old'))).equals(
        data
      )
    ).toBe(true);
    expect(
      (await materializeAndRead(store, secondManifestRel, path.join(dir, 'out-new'))).equals(
        data
      )
    ).toBe(true);
  });

  test('store failure before pack/index upload and after index upload keeps old data restorable', async () => {
    const setup = async (): Promise<{
      dir: string;
      store: LocalChunkStore;
      packId: string;
      indexName: string;
      manifestRelPath: string;
      data: Buffer;
    }> => {
      const dir = await tempDir();
      const baseDir = path.join(dir, 'dest');
      const store = createLocalChunkStore({ baseDir });
      const data = makeData(140 * 1024, 59);
      const sourcePath = await gzipToFile(data, dir, 'crash.sql.gz');
      const landed = await landChunkedArtifact({
        localFilePath: sourcePath,
        archiveName: 'crash.sql.gz',
        store,
        manifestRelPath: chunkManifestName('crash.sql.gz'),
        encryption: null,
        packTargetBytes: 4 * 1024 * 1024,
      });
      const [packId] = await packFiles(store);
      const indexName = indexFileName(packId!, false);
      const index = await readIndexChunks(store, indexName);
      const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
      const bytes = await fs.readFile(packPath);
      // Flip the gzip OS header byte: the pack hash breaks but every chunk
      // still decompresses to its original plaintext, so the old manifest is
      // restorable throughout the crashes.
      const firstEntry = index.chunks[0]!;
      bytes[firstEntry[1] + 9]! ^= 0x01;
      await fs.writeFile(packPath, bytes);
      const check = await verifyChunkStore({ store, readData: true });
      expect(check.damage.packs).toEqual([packId!]);
      expect(check.damage.manifests).toEqual([]);
      return { dir, store, packId: packId!, indexName, manifestRelPath: landed.manifestRelPath, data };
    };

    for (const failure of ['putPack', 'putIndex', 'deleteIndexes'] as const) {
      const ctx = await setup();
      let failed = false;
      const overrides: Partial<ChunkStore> = {};
      if (failure === 'putPack') {
        overrides.putPack = async () => {
          failed = true;
          throw new Error('simulated putPack failure');
        };
      } else if (failure === 'putIndex') {
        overrides.putIndex = async () => {
          failed = true;
          throw new Error('simulated putIndex failure');
        };
      } else {
        overrides.deleteIndexes = async () => {
          failed = true;
          throw new Error('simulated deleteIndexes failure');
        };
      }
      const crashing = wrapStore(ctx.store, overrides);
      await expect(
        repairChunkStore({
          store: crashing,
          packIds: [ctx.packId],
          indexNames: [],
        })
      ).rejects.toThrow(new RegExp(`simulated ${failure}`));
      expect(failed).toBe(true);
      expect(await indexFiles(ctx.store)).toContain(ctx.indexName);
      const raw = await materializeAndRead(
        ctx.store,
        ctx.manifestRelPath,
        path.join(ctx.dir, `out-${failure}`)
      );
      expect(raw.equals(ctx.data)).toBe(true);
    }
  });

  test('missing recipients: encrypted damaged pack is skipped, not retired', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'repair-missing-recipients', [recipient]);
    const data = makeData(120 * 1024, 61);
    const sourcePath = await gzipToFile(data, dir, 'enc.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'enc.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 4 * 1024 * 1024,
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, true);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const original = await fs.readFile(packPath);
    // Grow the pack by one byte: the listed size mismatches the index but all
    // chunk blobs remain healthy, so repair would salvage them if allowed.
    await fs.writeFile(packPath, Buffer.concat([original, Buffer.from([0])]));
    const indexBefore = await store.readIndex(indexName);

    const deep = await verifyChunkStore({ store, identities: [identity], readData: true });
    expect(deep.ok).toBe(false);
    expect(deep.damage.packs).toEqual([packId!]);

    const repaired = await repairChunkStore({
      store,
      identities: [identity],
      recipients: async () => null,
      packIds: deep.damage.packs,
      indexNames: deep.damage.indexes,
    });
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([]);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.salvagedChunks).toBe(0);
    expect(repaired.skipped).toEqual([
      {
        object: packId!,
        reason: expect.stringMatching(/recipients/i),
      },
    ]);
    expect(await indexFiles(store)).toEqual([indexName]);
    expect(Buffer.from(await store.readIndex(indexName)).equals(indexBefore)).toBe(true);
    expect((await fs.readFile(packPath)).length).toBe(original.length + 1);
  });

  test('missing identities: non-candidate encrypted indexes throw; candidate index is skipped with a key hint', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const other = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'repair-missing-identity', [recipient]);
    const data = makeData(100 * 1024, 67);
    const sourcePath = await gzipToFile(data, dir, 'enc.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'enc.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, true);

    await expect(
      repairChunkStore({
        store,
        recipients: [recipient],
        packIds: [],
        indexNames: [],
      })
    ).rejects.toThrow(/identities/i);

    const repaired = await repairChunkStore({
      store,
      identities: [other.identity],
      recipients: [recipient],
      packIds: [],
      indexNames: [indexName],
    });
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([]);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.skipped).toEqual([
      {
        object: indexName,
        reason: expect.stringMatching(/age key|vault/i),
      },
    ]);
    expect(await indexFiles(store)).toEqual([indexName]);

    const withCorrectIdentity = await repairChunkStore({
      store,
      identities: [identity],
      recipients: [recipient],
      packIds: [],
      indexNames: [indexName],
    });
    expect(withCorrectIdentity.skipped).toEqual([]);
    expect(withCorrectIdentity.retiredIndexes).toEqual([]);
    expect(await indexFiles(store)).toEqual([indexName]);
  });

  test('repair resolves an async identities provider once for concurrent encrypted index reads', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'repair-concurrent-identities', [recipient]);
    const data = makeData(700 * 1024, 89);
    const sourcePath = await gzipToFile(data, dir, 'multi.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'multi.sql.gz',
      store,
      manifestRelPath: chunkManifestName('multi.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 64 * 1024,
    });
    expect((await packFiles(store)).length).toBeGreaterThanOrEqual(2);
    let calls = 0;
    const repaired = await repairChunkStore({
      store,
      identities: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return [identity];
      },
      recipients: [recipient],
      packIds: [],
      indexNames: [],
    });
    expect(calls).toBe(1);
    expect(repaired.skipped).toEqual([]);
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([]);
  });

  test('local EIO pack: chunks are read one by one and healthy chunks are salvaged', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(900 * 1024, 73);
    const sourcePath = await gzipToFile(data, dir, 'eio.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'eio.sql.gz',
      store,
      manifestRelPath: chunkManifestName('eio.sql.gz'),
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, false);
    const index = await readIndexChunks(store, indexName);
    expect(index.chunks.length).toBeGreaterThanOrEqual(2);
    const packSize = (await store.listPacks()).find((pack) => pack.name === packId)!.size;
    const badEntry = index.chunks[1]!;
    const eioStore = wrapStore(store, {
      readPackRanges: async (id, ranges, signal) => {
        if (id === packId && ranges.length === 1) {
          const only = ranges[0]!;
          const full = only.offset === 0 && only.length === packSize;
          const badChunk = only.offset === badEntry[1] && only.length === badEntry[2];
          if (full || badChunk) {
            const error = new Error('Input/output error') as NodeJS.ErrnoException;
            error.code = 'EIO';
            throw error;
          }
        }
        return store.readPackRanges(id, ranges, signal);
      },
    });
    const repaired = await repairChunkStore({
      store: eioStore,
      packIds: [packId!],
      indexNames: [],
    });
    expect(repaired.retiredPacks).toEqual([packId!]);
    expect(repaired.retiredIndexes).toEqual([indexName]);
    expect(repaired.salvagedChunks).toBe(index.chunks.length - 1);
    expect(repaired.lostChunks).toBe(1);
    expect(repaired.writtenPacks).toBe(1);
    expect(repaired.skipped).toEqual([]);

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(false);
    expect(quick.chunks.missing).toBe(1);
  });

  test('candidate index: still-bad index is read twice and deleted; re-land heals', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(150 * 1024, 79);
    const sourcePath = await gzipToFile(data, dir, 'index-repair.sql.gz');
    const archiveName = 'index-repair.sql.gz';
    const first = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: chunkManifestName(archiveName),
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, false);
    await fs.writeFile(path.join(store.indexDir, indexName), '{not json');

    const verified = await verifyChunkStore({ store });
    expect(verified.ok).toBe(false);
    expect(verified.damage.indexes).toEqual([indexName]);
    expect(verified.damage.packs).toEqual([]);

    const repaired = await repairChunkStore({
      store,
      packIds: verified.damage.packs,
      indexNames: verified.damage.indexes,
    });
    expect(repaired.checkedPacks).toBe(0);
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([indexName]);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.skipped).toEqual([]);
    expect(await indexFiles(store)).toEqual([]);
    expect(await packFiles(store)).toEqual([packId!]);

    const secondManifestRel = `2026-12-24_01-00-00/${chunkManifestName(archiveName)}`;
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName,
      store,
      manifestRelPath: secondManifestRel,
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    const clean = await verifyChunkStore({ store, readData: true });
    expect(clean.ok).toBe(true);
    expect(clean.damage).toEqual(emptyDamage);
    expect(
      (await materializeAndRead(store, first.manifestRelPath, path.join(dir, 'out-old'))).equals(
        data
      )
    ).toBe(true);
    expect(
      (await materializeAndRead(store, secondManifestRel, path.join(dir, 'out-new'))).equals(
        data
      )
    ).toBe(true);
  });

  test('unreadable candidate pack is skipped and left untouched', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(120 * 1024, 83);
    const sourcePath = await gzipToFile(data, dir, 'unreadable.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'unreadable.sql.gz',
      store,
      manifestRelPath: chunkManifestName('unreadable.sql.gz'),
      encryption: null,
    });
    const [packId] = await packFiles(store);
    const indexName = indexFileName(packId!, false);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const before = await fs.readFile(packPath);
    const unreadable = wrapStore(store, {
      readPackRanges: async (id, ranges, signal) => {
        if (id === packId) throw new Error('network read failed');
        return store.readPackRanges(id, ranges, signal);
      },
    });
    const repaired = await repairChunkStore({
      store: unreadable,
      packIds: [packId!],
      indexNames: [],
    });
    expect(repaired.checkedPacks).toBe(1);
    expect(repaired.healthyPacks).toEqual([]);
    expect(repaired.retiredPacks).toEqual([]);
    expect(repaired.retiredIndexes).toEqual([]);
    expect(repaired.writtenPacks).toBe(0);
    expect(repaired.skipped).toEqual([
      {
        object: packId!,
        reason: expect.stringMatching(/Failed to read pack/i),
      },
    ]);
    expect(await indexFiles(store)).toEqual([indexName]);
    expect((await fs.readFile(packPath)).equals(before)).toBe(true);
  });

  test('repair retires indexes through the index cache without leaving a cached copy', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const cacheRoot = path.join(dir, 'index-cache');
    const inner = createLocalChunkStore({ baseDir });
    const data = makeData(300 * 1024, 71);
    const sourcePath = await gzipToFile(data, dir, 'cached.sql.gz');
    await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'cached.sql.gz',
      store: inner,
      manifestRelPath: chunkManifestName('cached.sql.gz'),
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    const [packId] = await packFiles(inner);
    const indexName = indexFileName(packId!, false);
    const cached = createIndexCachedChunkStore(inner, {
      configId: 'cfg-cache-repair',
      identity: {
        kind: 's3',
        endpoint: 'https://s3.example.test',
        region: 'us-east-1',
        bucket: 'bucket',
        prefix: 'dest',
      },
      rootDir: cacheRoot,
    });
    expect(cached.cacheDir).toBeTruthy();
    await cached.listIndexes();
    await cached.readIndex(indexName);
    const cacheBefore = await fs.readdir(cached.cacheDir!);
    expect(cacheBefore.some((name) => name.startsWith(`${indexName}~`))).toBe(true);

    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)]! ^= 0x01;
    await fs.writeFile(packPath, bytes);

    const deep = await verifyChunkStore({ store: cached, readData: true });
    expect(deep.damage.packs).toEqual([packId!]);
    const repaired = await repairChunkStore({
      store: cached,
      packIds: deep.damage.packs,
      indexNames: deep.damage.indexes,
    });
    expect(repaired.retiredPacks).toEqual([packId!]);
    expect(repaired.retiredIndexes).toEqual([indexName]);
    expect(await indexFiles(inner)).not.toContain(indexName);
    const cacheAfter = await fs.readdir(cached.cacheDir!);
    expect(cacheAfter.some((name) => name.startsWith(`${indexName}~`))).toBe(false);
    const relanded = await landChunkedArtifact({
      localFilePath: sourcePath,
      archiveName: 'cached.sql.gz',
      store: cached,
      manifestRelPath: `2026-12-23_01-00-00/${chunkManifestName('cached.sql.gz')}`,
      encryption: null,
      packTargetBytes: 4 * 1024 * 1024,
    });
    expect(relanded.stats.newChunks).toBe(1);
    const clean = await verifyChunkStore({ store: cached, readData: true });
    expect(clean.ok).toBe(true);
    expect(clean.damage).toEqual(emptyDamage);
  });
});

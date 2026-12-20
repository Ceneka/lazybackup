/**
 * Regressions for the compact (binary id) index structures used by landing,
 * restore planning and GC: results must not depend on the order in which the
 * concurrent index workers finish, a chunk present in several packs resolves
 * to the smallest pack id (landing/GC) or the first index in name order
 * (restore), and modes / unreadable indexes behave as before.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import { landChunkedArtifact } from './land';
import { planChunkedArtifact } from './materialize';
import { CHUNK_STORE_DIR, chunkManifestName, parseChunkManifest } from './manifest';
import { indexFileName, parseChunkIndex, serializeChunkIndex } from './pack-index';
import { createLocalChunkStore, type ChunkStore } from './store';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-compact-index-'));
  tempDirs.push(dir);
  return dir;
}

function makeData(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

/** Delays index reads by a per-name pseudo-random amount and records pack reads. */
function shuffledStore(inner: ChunkStore, seed: number) {
  const packReads: string[] = [];
  const delay = (name: string) => {
    const h = createHash('sha256').update(`${seed}:${name}`).digest();
    return h[0]! % 12;
  };
  const store: ChunkStore = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'readIndex') {
        return async (name: string, signal?: AbortSignal) => {
          await new Promise((resolve) => setTimeout(resolve, delay(name)));
          return target.readIndex(name, signal);
        };
      }
      if (prop === 'readPackRanges') {
        return async (packId: string, ranges: { offset: number; length: number }[], signal?: AbortSignal) => {
          packReads.push(packId);
          return target.readPackRanges(packId, ranges, signal);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, packReads };
}

type Fixture = {
  baseDir: string;
  store: ReturnType<typeof createLocalChunkStore>;
  gzPath: string;
  /** Duplicate packs written by the fixture, holding copies of existing chunks. */
  duplicatePacks: string[];
};

/**
 * Land one archive into many small packs, then add duplicate packs that hold
 * copies of existing chunks (a crash between repack upload and delete leaves
 * exactly this). Pack ids are content hashes, so some duplicates sort before
 * and some after the original pack.
 */
async function duplicateFixture(): Promise<Fixture> {
  const dir = await tempDir();
  const baseDir = path.join(dir, 'dest');
  const store = createLocalChunkStore({ baseDir });
  const gzPath = path.join(dir, 'a.gz');
  await fs.writeFile(gzPath, gzipSync(makeData(11, 3 * 1024 * 1024), { level: 1 }));
  await landChunkedArtifact({
    archiveName: 'a.gz',
    store,
    manifestRelPath: chunkManifestName('a.gz'),
    encryption: null,
    localFilePath: gzPath,
    packTargetBytes: 400_000,
  });
  const indexDir = path.join(baseDir, CHUNK_STORE_DIR, 'index');
  const packDir = path.join(baseDir, CHUNK_STORE_DIR, 'packs');
  const names = (await fs.readdir(indexDir)).filter((name) => name.endsWith('.idx')).sort();
  expect(names.length).toBeGreaterThan(3);
  const duplicatePacks: string[] = [];
  for (let d = 0; d < 6; d += 1) {
    // Copy two blobs from two different packs into a new pack (order varies).
    const pick = [names[d % names.length]!, names[(d * 3 + 1) % names.length]!];
    const blobs: Array<{ id: string; bytes: Buffer }> = [];
    for (const name of pick) {
      const packId = name.slice(0, 64);
      const index = parseChunkIndex(await fs.readFile(path.join(indexDir, name)), {
        packId,
        encryption: 'none',
      });
      const pack = await fs.readFile(path.join(packDir, `${packId}.pack`));
      const [id, offset, length] = index.chunks[d % index.chunks.length]!;
      if (!blobs.some((blob) => blob.id === id)) {
        blobs.push({ id, bytes: pack.subarray(offset, offset + length) });
      }
    }
    if (d % 2) blobs.reverse();
    blobs.push({ id: createHash('sha256').update(`filler${d}`).digest('hex'), bytes: Buffer.from(`f${d}`) });
    const packBytes = Buffer.concat(blobs.map((blob) => blob.bytes));
    const packId = createHash('sha256').update(packBytes).digest('hex');
    let offset = 0;
    const entries = blobs.map((blob) => {
      const entry: [string, number, number] = [blob.id, offset, blob.bytes.length];
      offset += blob.bytes.length;
      return entry;
    });
    await fs.writeFile(path.join(packDir, `${packId}.pack`), packBytes);
    await fs.writeFile(
      path.join(indexDir, indexFileName(packId, false)),
      serializeChunkIndex({
        format: 'lazybackup-chunk-index',
        version: 1,
        pack: packId,
        packSize: packBytes.length,
        encryption: 'none',
        chunks: entries,
      })
    );
    duplicatePacks.push(packId);
  }
  return { baseDir, store, gzPath, duplicatePacks };
}

/** chunk id → every pack id holding it, read straight from the index files. */
async function holdersById(baseDir: string): Promise<Map<string, string[]>> {
  const indexDir = path.join(baseDir, CHUNK_STORE_DIR, 'index');
  const holders = new Map<string, string[]>();
  for (const name of (await fs.readdir(indexDir)).filter((n) => n.endsWith('.idx'))) {
    const packId = name.slice(0, 64);
    const index = parseChunkIndex(await fs.readFile(path.join(indexDir, name)), {
      packId,
      encryption: 'none',
    });
    for (const [id] of index.chunks) holders.set(id, [...(holders.get(id) ?? []), packId]);
  }
  return holders;
}

function normalizeManifest(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString().replace(/"createdAt": "[^"]+"/, '"createdAt": "X"');
}

describe('compact index tables', () => {
  test('landing: duplicates resolve to the smallest pack id whatever the worker order', async () => {
    const fx = await duplicateFixture();
    const holders = await holdersById(fx.baseDir);
    expect([...holders.values()].some((packs) => packs.length > 1)).toBe(true);
    const results: string[] = [];
    for (const seed of [1, 2, 3, 4]) {
      const { store } = shuffledStore(fx.store, seed);
      const relPath = `v${seed}/${chunkManifestName('a.gz')}`;
      const landed = await landChunkedArtifact({
        archiveName: 'a.gz',
        store,
        manifestRelPath: relPath,
        encryption: null,
        localFilePath: fx.gzPath,
        packTargetBytes: 400_000,
      });
      expect(landed.stats.newChunks).toBe(0);
      const manifest = parseChunkManifest(landed.manifestBytes);
      const expectedPacks = [
        ...new Set(manifest.chunks.map((id) => holders.get(id)!.slice().sort()[0]!)),
      ].sort();
      expect(manifest.packs).toEqual(expectedPacks);
      results.push(normalizeManifest(landed.manifestBytes).replace(/"store": "[^"]+"/, ''));
    }
    expect(new Set(results).size).toBe(1);
  });

  test('landing: other-mode indexes are ignored and unreadable ones warn in name order', async () => {
    const fx = await duplicateFixture();
    const indexDir = path.join(fx.baseDir, CHUNK_STORE_DIR, 'index');
    const names = (await fs.readdir(indexDir)).filter((n) => n.endsWith('.idx')).sort();
    // An encrypted index (other mode) is never read by a plain run.
    await fs.writeFile(path.join(indexDir, `${'f'.repeat(64)}.idx.age`), 'not age');
    const broken = [names[4]!, names[1]!];
    for (const name of broken) await fs.writeFile(path.join(indexDir, name), '{"broken":');
    for (const seed of [5, 6, 7]) {
      const { store } = shuffledStore(fx.store, seed);
      const landed = await landChunkedArtifact({
        archiveName: 'a.gz',
        store,
        manifestRelPath: `v${seed}/${chunkManifestName('a.gz')}`,
        encryption: null,
        localFilePath: fx.gzPath,
        packTargetBytes: 400_000,
      });
      const warnings = landed.log.split('\n').filter((line) => line.startsWith('Ignoring chunk index'));
      expect(warnings.map((line) => line.split(' ')[3])).toEqual(broken.slice().sort());
      expect(landed.log).not.toContain('.idx.age');
    }
  });

  test('restore plan: reads the first index in name order for duplicated chunks, any worker order', async () => {
    const fx = await duplicateFixture();
    const holders = await holdersById(fx.baseDir);
    const manifest = parseChunkManifest(await fx.store.readManifest(chunkManifestName('a.gz')));
    const reads = new Set<string>();
    for (const seed of [8, 9, 10]) {
      const { store, packReads } = shuffledStore(fx.store, seed);
      const plan = await planChunkedArtifact({ store, manifestRelPath: chunkManifestName('a.gz'), concurrency: 1 });
      expect(plan.manifest.chunkCount).toBe(manifest.chunks.length);
      const chunks: Buffer[] = [];
      for await (const chunk of plan.open()) chunks.push(chunk as Buffer);
      const used = new Set(packReads);
      for (const id of manifest.chunks) {
        const first = holders.get(id)!.slice().sort()[0]!;
        expect(used.has(first)).toBe(true);
      }
      reads.add(packReads.join(','));
      expect(Buffer.concat(chunks).length).toBe(plan.emittedBytes!);
    }
    expect(reads.size).toBe(1);
  });

  test('restore plan: a missing chunk names the first unresolved manifest chunk and the unreadable indexes', async () => {
    const fx = await duplicateFixture();
    const indexDir = path.join(fx.baseDir, CHUNK_STORE_DIR, 'index');
    const manifest = parseChunkManifest(await fx.store.readManifest(chunkManifestName('a.gz')));
    const holders = await holdersById(fx.baseDir);
    // Break every index of the pack holding the middle chunk (only one holder).
    const target = manifest.chunks.find((id, i) => i > 3 && holders.get(id)!.length === 1)!;
    const victim = indexFileName(holders.get(target)![0]!, false);
    await fs.writeFile(path.join(indexDir, victim), 'nope');
    const messages = new Set<string>();
    for (const seed of [11, 12]) {
      const { store } = shuffledStore(fx.store, seed);
      const error = await planChunkedArtifact({ store, manifestRelPath: chunkManifestName('a.gz') }).catch(
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(Error);
      messages.add((error as Error).message);
    }
    expect(messages.size).toBe(1);
    const [message] = [...messages];
    const firstMissing = manifest.chunks.find((id) => holders.get(id)!.every((p) => indexFileName(p, false) === victim))!;
    expect(message).toContain(`Chunk ${firstMissing} referenced by`);
    expect(message).toContain(`(1 unreadable chunk index(es): ${victim}: Invalid chunk index JSON`);
  });

  test('GC: duplicated chunks keep one canonical copy and decisions do not depend on worker order', async () => {
    const results = new Set<string>();
    for (const seed of [13, 14, 15]) {
      const fx = await duplicateFixture();
      // Age every object so dead/duplicate packs are eligible.
      for (const sub of ['packs', 'index']) {
        const dir = path.join(fx.baseDir, CHUNK_STORE_DIR, sub);
        for (const name of await fs.readdir(dir)) {
          const old = new Date(Date.now() - 3 * 3_600_000);
          await fs.utimes(path.join(dir, name), old, old);
        }
      }
      const { store } = shuffledStore(fx.store, seed);
      const result = await gcChunkStore({ store, repack: false });
      expect(result.skipped).toBe(false);
      results.add(JSON.stringify(result));
      // Restore still works after GC.
      const plan = await planChunkedArtifact({ store: fx.store, manifestRelPath: chunkManifestName('a.gz') });
      for await (const _ of plan.open()) {
        // drain
      }
    }
    expect(results.size).toBe(1);
  });
});

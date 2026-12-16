import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import { landChunkedArtifact } from './land';
import { materializeChunkedArtifact } from './materialize';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  chunkFileName,
  chunkManifestName,
  parseChunkManifest,
  serializeChunkManifest,
  type ChunkManifest,
} from './manifest';
import {
  createLocalChunkStore,
  type ChunkStore,
  type LocalChunkStore,
} from './store';

const tempDirs: string[] = [];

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

async function gzipFile(dir: string, name: string, data: Buffer): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, gzipSync(data, { level: 6 }));
  return filePath;
}

function refsOf(manifest: ChunkManifest): Set<string> {
  const encrypted = manifest.encryption === 'age';
  return new Set(manifest.chunks.map((id) => chunkFileName(id, encrypted)));
}

describe('gcChunkStore', () => {
  test('deletes only chunks unique to a removed manifest', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    // Use two archives sharing a big prefix so many chunks overlap.
    const shared = makeData(3, 3 * 1024 * 1024);
    const other = Buffer.concat([shared, makeData(4, 600 * 1024)]);
    const fileA = await gzipFile(dir, 'a.sql.gz', shared);
    const fileB = await gzipFile(dir, 'b.sql.gz', other);

    const landedA = await landChunkedArtifact({
      localFilePath: fileA,
      archiveName: 'a.sql.gz',
      store,
      manifestRelPath: chunkManifestName('a.sql.gz'),
      encryption: null,
    });
    const landedB = await landChunkedArtifact({
      localFilePath: fileB,
      archiveName: 'b.sql.gz',
      store,
      manifestRelPath: chunkManifestName('b.sql.gz'),
      encryption: null,
    });
    const manifestA = parseChunkManifest(landedA.manifestBytes);
    const manifestB = parseChunkManifest(landedB.manifestBytes);
    const refsA = refsOf(manifestA);
    const refsB = refsOf(manifestB);
    const uniqueToA = [...refsA].filter((name) => !refsB.has(name));
    expect(uniqueToA.length).toBeGreaterThan(0);
    expect(uniqueToA.length).toBeLessThan(refsA.size);
    expect(landedB.stats.newChunks).toBeGreaterThan(0);

    const before = await store.listChunks();
    const expectedBytes = uniqueToA.reduce((sum, name) => sum + (before.get(name)?.size ?? 0), 0);

    // Remove manifest A; its shared chunks must stay because B references them.
    await fs.rm(path.join(baseDir, chunkManifestName('a.sql.gz')));
    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.manifests).toBe(1);
    expect(result.referenced).toBe(refsB.size);
    expect(result.deleted).toBe(uniqueToA.length);
    expect(result.deletedBytes).toBe(expectedBytes);

    const after = await store.listChunks();
    for (const name of refsB) expect(after.has(name)).toBe(true);
    for (const name of uniqueToA) expect(after.has(name)).toBe(false);

    // Manifest B still materializes after GC.
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('b.sql.gz'),
      expectedManifestSha256: landedB.manifestSha256,
      outputDir: path.join(dir, 'out'),
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(other)).toBe(true);

    // Second GC is a no-op (manifest A copy is gone, orphan chunks already deleted).
    const second = await gcChunkStore({ store, minAgeMs: 0 });
    expect(second.skipped).toBe(false);
    expect(second.deleted).toBe(0);
  });

  test('a corrupt or unreadable manifest skips GC without deleting anything', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeData(5, 1500 * 1024);
    const input = await gzipFile(dir, 'ok.sql.gz', data);
    await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'ok.sql.gz',
      store,
      manifestRelPath: chunkManifestName('ok.sql.gz'),
      encryption: null,
    });
    const orphanId = createHash('sha256').update('orphan-data').digest('hex');
    const orphanName = chunkFileName(orphanId, false);
    await store.putChunk(orphanName, Buffer.from('orphan'));

    await fs.writeFile(path.join(baseDir, 'broken.chunks.json'), '{ definitely not json');
    const before = await store.listChunks();
    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('broken.chunks.json');
    expect(result.manifests).toBe(0);
    expect(result.referenced).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.deletedBytes).toBe(0);
    expect((await store.listChunks()).size).toBe(before.size);
    expect((await store.listChunks()).has(orphanName)).toBe(true);
  });

  test('respects minAgeMs for unreferenced chunks', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const oldId = createHash('sha256').update('old-orphan').digest('hex');
    const freshId = createHash('sha256').update('fresh-orphan').digest('hex');
    const oldName = chunkFileName(oldId, false);
    const freshName = chunkFileName(freshId, false);
    const oldBytes = Buffer.from('old-orphan-bytes');
    const freshBytes = Buffer.from('fresh-orphan-bytes');
    await store.putChunk(oldName, oldBytes);
    await store.putChunk(freshName, freshBytes);
    const oldPath = path.join(baseDir, CHUNK_STORE_DIR, oldName);
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(oldPath, oldTime, oldTime);

    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    expect(result.manifests).toBe(0);
    expect(result.deleted).toBe(1);
    expect(result.deletedBytes).toBe(oldBytes.length);
    const remaining = await store.listChunks();
    expect(remaining.has(oldName)).toBe(false);
    expect(remaining.has(freshName)).toBe(true);

    const resultZero = await gcChunkStore({ store, minAgeMs: 0 });
    expect(resultZero.deleted).toBe(1);
    expect((await store.listChunks()).has(freshName)).toBe(false);
  });

  test('A4 oversize manifest skips GC conservatively', async () => {
    const dir = await tempDir();
    const baseStore = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const orphanId = createHash('sha256').update('oversize-orphan').digest('hex');
    const orphanName = chunkFileName(orphanId, false);
    await baseStore.putChunk(orphanName, Buffer.from('orphan'));
    const store = {
      label: baseStore.label,
      listManifests: async () => ['big.chunks.json'],
      readManifest: async () =>
        ({ byteLength: MAX_MANIFEST_BYTES + 1 }) as unknown as Uint8Array,
      listChunks: (signal?: AbortSignal) => baseStore.listChunks(signal),
      deleteChunks: (names: string[], signal?: AbortSignal) =>
        baseStore.deleteChunks(names, signal),
    } as unknown as ChunkStore;
    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('big.chunks.json');
    expect(result.reason).toMatch(/exceeds maximum size/i);
    expect((await baseStore.listChunks()).has(orphanName)).toBe(true);
  });

  test('B5 local GC sweeps its own stale chunk/manifest temp files only', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const shardDir = path.join(baseDir, CHUNK_STORE_DIR, 'ab');
    const versionDir = path.join(baseDir, '2026-12-16_03-00-00');
    await fs.mkdir(shardDir, { recursive: true });
    await fs.mkdir(versionDir, { recursive: true });
    const oldFiles = [
      path.join(shardDir, '.tmp-123-abcdef'),
      path.join(baseDir, '.web.sql.gz.chunks.json.abc123.tmp'),
      path.join(versionDir, '.web.sql.gz.chunks.json.def456.tmp'),
    ];
    const freshFiles = [
      path.join(shardDir, '.tmp-456-abcdef'),
      path.join(baseDir, '.web.sql.gz.chunks.json.fresh1.tmp'),
      path.join(versionDir, '.web.sql.gz.chunks.json.fresh2.tmp'),
    ];
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const file of oldFiles) {
      await fs.writeFile(file, 'old-temp');
      await fs.utimes(file, oldTime, oldTime);
    }
    for (const file of freshFiles) {
      await fs.writeFile(file, 'fresh-temp');
    }
    await fs.writeFile(path.join(baseDir, 'unrelated.tmp'), 'keep me');
    await fs.utimes(path.join(baseDir, 'unrelated.tmp'), oldTime, oldTime);

    const result = await gcChunkStore({ store, minAgeMs: 60 * 60 * 1000 });
    expect(result.skipped).toBe(false);
    for (const file of oldFiles) {
      await expect(fs.stat(file)).rejects.toThrow();
    }
    for (const file of freshFiles) {
      await expect(fs.stat(file)).resolves.toBeTruthy();
    }
    await expect(fs.stat(path.join(baseDir, 'unrelated.tmp'))).resolves.toBeTruthy();
  });

  test('ignores manifests whose store field points outside this store', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store: LocalChunkStore = createLocalChunkStore({ baseDir });
    const foreignId = createHash('sha256').update('foreign-chunk').digest('hex');
    const foreignName = chunkFileName(foreignId, false);
    await store.putChunk(foreignName, Buffer.from('foreign-bytes'));

    const manifest: ChunkManifest = {
      format: 'lazybackup-chunks',
      version: 1,
      createdAt: new Date().toISOString(),
      archive: 'foreign.gz',
      encoding: 'gzip-members',
      encryption: null,
      chunker: {
        algorithm: 'fastcdc-gear32-v1',
        min: 65536,
        avg: 131072,
        max: 524288,
      },
      store: '../.lazybackup-chunks',
      chunks: [foreignId],
      rawSize: 10,
      contentSha256: 'a'.repeat(64),
    };
    await fs.writeFile(
      path.join(baseDir, chunkManifestName('foreign.gz')),
      serializeChunkManifest(manifest)
    );

    const result = await gcChunkStore({ store, minAgeMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.manifests).toBe(1);
    expect(result.referenced).toBe(0);
    expect(result.deleted).toBe(1);
    expect((await store.listChunks()).has(foreignName)).toBe(false);
  });
});

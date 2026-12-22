import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { CHUNK_STORE_DIR } from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  PACKS_DIR,
  assertPackRanges,
  indexFileName,
  packFileName,
} from './pack-index';
import {
  ChunkMissingError,
  createLocalChunkStore,
  isChunkMissingError,
} from './store';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-store-'));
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

async function writeTempPack(dir: string, content: Buffer, name = 'pack.tmp'): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, content, { mode: 0o600 });
  return filePath;
}

describe('LocalChunkStore packs/indexes', () => {
  test('putPack moves the file atomically, listings ignore temp names, putIndex is atomic', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    expect(await store.listPacks()).toEqual([]);
    expect(await store.listIndexes()).toEqual([]);

    const packBytes = Buffer.from('pack-one-bytes');
    const packId = sha256(packBytes);
    const source = await writeTempPack(dir, packBytes);
    await store.putPack(packId, source);
    // Local putPack renames (consumes) the source file.
    await expect(fs.stat(source)).rejects.toThrow();
    const storedPath = path.join(
      store.baseDir,
      CHUNK_STORE_DIR,
      PACKS_DIR,
      packFileName(packId)
    );
    expect((await fs.readFile(storedPath)).equals(packBytes)).toBe(true);

    const indexName = indexFileName(packId, false);
    const indexBytes = Buffer.from('{"index":true}');
    await store.putIndex(indexName, indexBytes);

    const packs = await store.listPacks();
    expect(packs).toHaveLength(1);
    expect(packs[0]!.name).toBe(packId);
    expect(packs[0]!.size).toBe(packBytes.length);
    expect(packs[0]!.mtimeMs).toBeGreaterThan(0);
    const indexes = await store.listIndexes();
    expect(indexes.map((i) => i.name)).toEqual([indexName]);
    expect(indexes[0]!.size).toBe(indexBytes.length);

    // Temp/unrelated files are invisible to listings.
    await fs.writeFile(path.join(store.packsDir, '.tmp-visible-test'), 'tmp');
    await fs.writeFile(path.join(store.packsDir, 'not-a-pack.pack'), 'x');
    await fs.writeFile(path.join(store.indexDir, '.tmp-index-test'), 'tmp');
    await fs.writeFile(path.join(store.indexDir, 'not-an-index.idx'), 'x');
    expect((await store.listPacks()).map((p) => p.name)).toEqual([packId]);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([indexName]);
    const packEntries = await fs.readdir(store.packsDir);
    expect(packEntries.some((name) => name.startsWith('.tmp-') && name !== '.tmp-visible-test' && name !== '.tmp-index-test')).toBe(
      false
    );
    expect((await fs.readFile(path.join(store.indexDir, indexName))).equals(indexBytes)).toBe(
      true
    );
  });

  test('putPack replaces an existing orphan pack with the same id', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const good = Buffer.from('good pack bytes');
    const packId = sha256(good);
    const badSource = await writeTempPack(dir, Buffer.from('corrupt old pack'), 'bad.tmp');
    await store.putPack(packId, badSource);
    const storedPath = path.join(store.packsDir, packFileName(packId));
    expect((await fs.readFile(storedPath)).toString()).toBe('corrupt old pack');

    const goodSource = await writeTempPack(dir, good, 'good.tmp');
    await store.putPack(packId, goodSource);
    expect((await fs.readFile(storedPath)).equals(good)).toBe(true);
    expect((await store.listPacks()).find((pack) => pack.name === packId)?.size).toBe(
      good.length
    );
  });

  test('readPackRanges returns exact positioned slices and rejects bad requests', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const packBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    const packId = sha256(packBytes);
    await store.putPack(packId, await writeTempPack(dir, packBytes));

    const slices = await store.readPackRanges(packId, [
      { offset: 0, length: 5 },
      { offset: 10, length: 6 },
      { offset: 30, length: 6 },
    ]);
    expect(Buffer.from(slices[0]!).toString()).toBe('01234');
    expect(Buffer.from(slices[1]!).toString()).toBe('abcdef');
    expect(Buffer.from(slices[2]!).toString()).toBe('uvwxyz');
    expect(await store.readPackRanges(packId, [])).toEqual([]);

    // Range beyond EOF: truncated -> integrity error.
    await expect(
      store.readPackRanges(packId, [{ offset: 30, length: 10 }])
    ).rejects.toThrow(/integrity/i);
    await expect(
      store.readPackRanges('f'.repeat(64), [{ offset: 0, length: 1 }])
    ).rejects.toThrow(/Pack f{64}\.pack is missing/);
    await expect(
      store.readPackRanges('../evil', [{ offset: 0, length: 1 }])
    ).rejects.toThrow(/Invalid pack id/);
    await expect(
      store.readPackRanges(packId, [{ offset: 0, length: 0 }])
    ).rejects.toThrow(/Invalid pack range length/);
    await expect(
      store.readPackRanges(packId, [{ offset: 0, length: MAX_PACK_BYTES + 1 }])
    ).rejects.toThrow(/exceeds maximum/);
    await expect(
      store.readPackRanges(packId, [
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
      ])
    ).rejects.toThrow(/batch exceeds maximum/);
    expect(() => assertPackRanges([])).not.toThrow();
  });

  test('readIndex/readPackRanges report missing and oversized objects clearly', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const missingIndex = await store
      .readIndex(`${'a'.repeat(64)}.idx`)
      .catch((error: unknown) => error);
    expect(missingIndex).toBeInstanceOf(ChunkMissingError);
    expect(isChunkMissingError(missingIndex)).toBe(true);
    expect((missingIndex as ChunkMissingError).kind).toBe('index');
    expect((missingIndex as Error).message).toContain(`${'a'.repeat(64)}.idx`);

    const oversizedName = indexFileName('b'.repeat(64), false);
    await store.putIndex(oversizedName, Buffer.alloc(MAX_INDEX_BYTES + 1, 0x20));
    await expect(store.readIndex(oversizedName)).rejects.toThrow(/exceeds maximum size/);
  });

  test('deletePacks/deleteIndexes validate names and remove objects (missing ignored)', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const packA = sha256(Buffer.from('a'));
    const packB = sha256(Buffer.from('b'));
    await store.putPack(packA, await writeTempPack(dir, Buffer.from('a'), 'a.tmp'));
    await store.putPack(packB, await writeTempPack(dir, Buffer.from('b'), 'b.tmp'));
    const idxA = indexFileName(packA, false);
    const idxB = indexFileName(packB, true);
    await store.putIndex(idxA, Buffer.from('a'));
    await store.putIndex(idxB, Buffer.from('b'));

    await expect(store.deletePacks(['../evil'])).rejects.toThrow(/Invalid pack id/);
    await expect(store.deleteIndexes(['../evil.idx'])).rejects.toThrow(
      /Invalid chunk index name/
    );
    expect((await store.listPacks()).map((p) => p.name).sort()).toEqual([packA, packB].sort());

    await store.deleteIndexes([idxA, `${'c'.repeat(64)}.idx`]);
    await expect(store.listIndexes()).resolves.toMatchObject([{ name: idxB }]);
    await store.deletePacks([packA, 'd'.repeat(64)]);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([packB]);
    await store.deletePacks([packB]);
    await store.deleteIndexes([idxB]);
    expect(await store.listPacks()).toEqual([]);
    expect(await store.listIndexes()).toEqual([]);
  });

  test('sweepTemp removes stale pack/index/manifest temps only and returns count', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const versionDir = path.join(baseDir, '2026-12-16_03-00-00');
    await fs.mkdir(store.packsDir, { recursive: true });
    await fs.mkdir(store.indexDir, { recursive: true });
    await fs.mkdir(versionDir, { recursive: true });
    const oldFiles = [
      path.join(store.packsDir, '.tmp-old-pack'),
      path.join(store.indexDir, '.tmp-old-index'),
      path.join(baseDir, '.web.sql.gz.chunks.json.abc123.tmp'),
      path.join(versionDir, '.web.sql.gz.chunks.json.def456.tmp'),
    ];
    const freshFiles = [
      path.join(store.packsDir, '.tmp-fresh-pack'),
      path.join(store.indexDir, '.tmp-fresh-index'),
      path.join(baseDir, '.web.sql.gz.chunks.json.abc111.tmp'),
      path.join(versionDir, '.web.sql.gz.chunks.json.def222.tmp'),
    ];
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const file of oldFiles) {
      await fs.writeFile(file, 'old-temp');
      await fs.utimes(file, oldTime, oldTime);
    }
    for (const file of freshFiles) await fs.writeFile(file, 'fresh-temp');
    const unrelated = path.join(baseDir, 'unrelated.tmp');
    await fs.writeFile(unrelated, 'keep me');
    await fs.utimes(unrelated, oldTime, oldTime);

    expect(await store.sweepTemp(60 * 60 * 1000)).toBe(oldFiles.length);
    for (const file of oldFiles) await expect(fs.stat(file)).rejects.toThrow();
    for (const file of freshFiles) await expect(fs.stat(file)).resolves.toBeTruthy();
    await expect(fs.stat(unrelated)).resolves.toBeTruthy();
    expect(await store.sweepTemp(0)).toBe(freshFiles.length);
    await expect(fs.stat(unrelated)).resolves.toBeTruthy();
  });

  test('name validation rejects traversal for every object operation', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    await expect(store.putIndex('../evil.idx', Buffer.from('x'))).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(store.readIndex('../evil.idx')).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(store.putPack('../evil', path.join(dir, 'x'))).rejects.toThrow(
      /Invalid pack id/
    );
    await expect(store.putPack('A'.repeat(64), path.join(dir, 'x'))).rejects.toThrow(
      /Invalid pack id/
    );
    expect(await store.listPacks()).toEqual([]);
    expect(await store.listIndexes()).toEqual([]);
  });
});

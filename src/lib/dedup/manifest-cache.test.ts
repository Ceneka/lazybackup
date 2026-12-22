import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import {
  IndexCachedChunkStore,
  createIndexCachedChunkStore,
  indexCacheIdentityHash,
  removeDedupIndexCache,
  type DedupIndexCacheIdentity,
} from './index-cache';
import { landChunkedArtifact } from './land';
import { chunkManifestName, parseChunkManifest } from './manifest';
import {
  MANIFEST_CACHE_SUBDIR,
  decodeManifestCacheEntry,
  encodeManifestCacheEntry,
  manifestCacheEntryFromBytes,
  manifestCacheStem,
  writeManifestCacheEntryFile,
  type ManifestCacheEntry,
} from './manifest-cache';
import { LocalChunkStore, type StoreObjectInfo } from './store';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-manifest-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sampleEntry(count = 3, resolves = true): ManifestCacheEntry {
  return {
    relPath: '2026-12-21_10-00-00/db.sql.gz.chunks.json',
    manifestSize: 12345,
    manifestSha256: createHash('sha256').update('m').digest('hex'),
    resolves,
    ids: resolves ? randomBytes(count * 32) : new Uint8Array(0),
  };
}

describe('manifest cache entry format', () => {
  test('round trip (in memory and through the streaming file writer)', async () => {
    const entry = sampleEntry(5);
    const encoded = encodeManifestCacheEntry(entry);
    const decoded = decodeManifestCacheEntry(encoded, {
      relPath: entry.relPath,
      manifestSize: entry.manifestSize,
    });
    expect(decoded.resolves).toBe(true);
    expect(decoded.manifestSha256).toBe(entry.manifestSha256);
    expect(Buffer.from(decoded.ids).equals(Buffer.from(entry.ids))).toBe(true);

    const file = path.join(await tempDir(), 'entry');
    await writeManifestCacheEntryFile(file, entry);
    expect((await fs.readFile(file)).equals(encoded)).toBe(true);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);

    const other = sampleEntry(0, false);
    expect(
      decodeManifestCacheEntry(encodeManifestCacheEntry(other), {
        relPath: other.relPath,
        manifestSize: other.manifestSize,
      })
    ).toMatchObject({ resolves: false });
  });

  test('truncated, bad magic, flipped bits, wrong rel path or size are rejected', () => {
    const entry = sampleEntry(4);
    const expected = { relPath: entry.relPath, manifestSize: entry.manifestSize };
    const encoded = encodeManifestCacheEntry(entry);

    expect(() => decodeManifestCacheEntry(encoded.subarray(0, encoded.length - 1), expected)).toThrow(
      /length/
    );
    expect(() => decodeManifestCacheEntry(encoded.subarray(0, 20), expected)).toThrow(/truncated/);
    const badMagic = Buffer.from(encoded);
    badMagic[0] = 0x58;
    expect(() => decodeManifestCacheEntry(badMagic, expected)).toThrow(/magic/);
    // A flipped id bit or the "resolves" flag cleared: the checksum catches both,
    // so a damaged entry can never silently drop live ids.
    const flippedId = Buffer.from(encoded);
    flippedId[encoded.length - 40] ^= 1;
    expect(() => decodeManifestCacheEntry(flippedId, expected)).toThrow(/checksum/);
    const clearedFlag = Buffer.from(encoded);
    clearedFlag[52] = 0;
    expect(() => decodeManifestCacheEntry(clearedFlag, expected)).toThrow(/checksum/);
    expect(() =>
      decodeManifestCacheEntry(encoded, { ...expected, relPath: 'other.gz.chunks.json' })
    ).toThrow(/another manifest/);
    expect(() =>
      decodeManifestCacheEntry(encoded, { ...expected, manifestSize: expected.manifestSize + 1 })
    ).toThrow(/size/);
    expect(() =>
      encodeManifestCacheEntry({ ...entry, resolves: false })
    ).toThrow(/another store/);
  });

  test('entries are built with the GC manifest rules (store field, ids, size cap)', async () => {
    const dir = await tempDir();
    const store = new LocalChunkStore({ baseDir: path.join(dir, 'remote') });
    const file = path.join(dir, 'a.gz');
    await fs.writeFile(file, gzipSync(randomBytes(300 * 1024)));
    await landChunkedArtifact({
      localFilePath: file,
      archiveName: 'a.gz',
      store,
      manifestRelPath: chunkManifestName('a.gz'),
      encryption: null,
    });
    const bytes = await store.readManifest(chunkManifestName('a.gz'));
    const manifest = parseChunkManifest(bytes);
    const entry = manifestCacheEntryFromBytes(chunkManifestName('a.gz'), bytes);
    expect(entry.resolves).toBe(true);
    expect(entry.manifestSize).toBe(bytes.byteLength);
    expect(entry.manifestSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(Buffer.from(entry.ids).toString('hex')).toBe(manifest.chunks.join(''));
    // Same bytes under a version folder: `store` no longer resolves, no ids kept.
    const elsewhere = manifestCacheEntryFromBytes(`v1/${chunkManifestName('a.gz')}`, bytes);
    expect(elsewhere.resolves).toBe(false);
    expect(elsewhere.ids.byteLength).toBe(0);
    expect(() => manifestCacheEntryFromBytes('x.gz.chunks.json', Buffer.from('{}'))).toThrow();
  });
});

// ---------------------------------------------------------------------------
// The wrapper over a local "remote" store that lists manifest infos.

const IDENTITY: DedupIndexCacheIdentity = {
  kind: 's3',
  endpoint: 'https://s3.example.test',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'backups/job',
};

class InfoStore extends LocalChunkStore {
  readManifestCalls: string[] = [];
  readonly etags = new Map<string, string>();
  failManifestList = false;

  override async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    this.readManifestCalls.push(relPath);
    return super.readManifest(relPath, signal);
  }

  async listManifestInfos(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    if (this.failManifestList) throw new Error('manifest listing failed');
    const names = await this.listManifests(signal);
    const infos: StoreObjectInfo[] = [];
    for (const name of names) {
      const stat = await fs.stat(path.join(this.baseDir, name));
      infos.push({
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        etag: this.etags.get(name) ?? '"e1"',
      });
    }
    return infos;
  }
}

async function setup() {
  const dir = await tempDir();
  const inner = new InfoStore({ baseDir: path.join(dir, 'remote') });
  const cacheRoot = path.join(dir, 'cache');
  const wrap = (env: NodeJS.ProcessEnv = {}) =>
    createIndexCachedChunkStore(inner, {
      configId: 'cfg-m',
      identity: IDENTITY,
      rootDir: cacheRoot,
      env,
    });
  const manifestDir = path.join(
    cacheRoot,
    'cfg-m',
    indexCacheIdentityHash(IDENTITY),
    MANIFEST_CACHE_SUBDIR
  );
  const landOne = async (archive: string, relDir = '') => {
    const file = path.join(dir, archive);
    await fs.writeFile(file, gzipSync(randomBytes(200 * 1024), { level: 1 }));
    await landChunkedArtifact({
      localFilePath: file,
      archiveName: archive,
      store: inner,
      manifestRelPath: `${relDir}${chunkManifestName(archive)}`,
      encryption: null,
    });
  };
  return { dir, inner, wrap, cacheRoot, manifestDir, landOne };
}

async function entries(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [] as string[])).sort();
}

async function readAllIds(store: IndexCachedChunkStore) {
  const out = new Map<string, string>();
  for (const relPath of await store.listManifests()) {
    const { ids } = await store.readManifestLiveChunkIds(relPath);
    out.set(relPath, Buffer.from(ids).toString('hex'));
  }
  return out;
}

describe('IndexCachedChunkStore manifest cache', () => {
  test('miss writes an entry; the next listing serves it without a store read', async () => {
    const { inner, wrap, manifestDir, landOne } = await setup();
    await landOne('a.gz');
    await landOne('b.gz', 'v1/');

    const first = wrap();
    const idsFirst = await readAllIds(first);
    expect(inner.readManifestCalls.sort()).toEqual(['a.gz.chunks.json', 'v1/b.gz.chunks.json']);
    expect(first.indexCacheStats()).toMatchObject({
      manifestListed: 2,
      manifestReads: 2,
      manifestCached: 0,
    });
    const files = await entries(manifestDir);
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.startsWith(`${manifestCacheStem('a.gz.chunks.json')}~`))).toBe(
      true
    );
    for (const file of files) {
      expect((await fs.stat(path.join(manifestDir, file))).mode & 0o777).toBe(0o600);
    }

    inner.readManifestCalls = [];
    const second = wrap();
    const idsSecond = await readAllIds(second);
    expect(inner.readManifestCalls).toEqual([]);
    expect(idsSecond).toEqual(idsFirst);
    expect(second.indexCacheStats()).toMatchObject({ manifestReads: 0, manifestCached: 2 });
    // Base and version-folder manifests both resolve to this store.
    expect([...idsSecond.values()].every((hex) => hex.length > 0)).toBe(true);
  });

  test('a changed ETag or size is a miss and replaces the entry', async () => {
    const { inner, wrap, manifestDir, landOne } = await setup();
    await landOne('a.gz');
    await readAllIds(wrap());
    const before = await entries(manifestDir);

    inner.etags.set('a.gz.chunks.json', '"e2"');
    inner.readManifestCalls = [];
    const store = wrap();
    await readAllIds(store);
    expect(inner.readManifestCalls).toEqual(['a.gz.chunks.json']);
    expect(store.indexCacheStats()).toMatchObject({ manifestPruned: 1, manifestReads: 1 });
    const after = await entries(manifestDir);
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);

    // Rewritten with different bytes (and size): miss again.
    await landOne('a.gz');
    inner.readManifestCalls = [];
    await readAllIds(wrap());
    expect(inner.readManifestCalls).toEqual(['a.gz.chunks.json']);
  });

  test('a manifest that leaves the listing is pruned; a listing error prunes nothing', async () => {
    const { inner, wrap, manifestDir, landOne } = await setup();
    await landOne('a.gz');
    await landOne('b.gz');
    await readAllIds(wrap());
    expect(await entries(manifestDir)).toHaveLength(2);

    await fs.rm(path.join(inner.baseDir, 'a.gz.chunks.json'));
    inner.failManifestList = true;
    await expect(wrap().listManifests()).rejects.toThrow('manifest listing failed');
    expect(await entries(manifestDir)).toHaveLength(2);

    inner.failManifestList = false;
    const store = wrap();
    expect(await store.listManifests()).toEqual(['b.gz.chunks.json']);
    expect(store.indexCacheStats().manifestPruned).toBe(1);
    const left = await entries(manifestDir);
    expect(left).toHaveLength(1);
    expect(left[0]!.startsWith(`${manifestCacheStem('b.gz.chunks.json')}~`)).toBe(true);
  });

  test('corrupt or truncated entries are dropped and re-read from the store once', async () => {
    const { inner, wrap, manifestDir, landOne } = await setup();
    await landOne('a.gz');
    await landOne('b.gz');
    const good = await readAllIds(wrap());
    const [fileA, fileB] = await entries(manifestDir);
    const fullA = path.join(manifestDir, fileA!);
    const bytesA = await fs.readFile(fullA);
    bytesA[bytesA.length - 50] ^= 0xff;
    await fs.writeFile(fullA, bytesA);
    const fullB = path.join(manifestDir, fileB!);
    await fs.truncate(fullB, (await fs.stat(fullB)).size - 7);

    inner.readManifestCalls = [];
    const store = wrap();
    expect(await readAllIds(store)).toEqual(good);
    expect(inner.readManifestCalls).toHaveLength(2);
    expect(store.indexCacheStats()).toMatchObject({ manifestHealed: 2, manifestReads: 2 });

    inner.readManifestCalls = [];
    expect(await readAllIds(wrap())).toEqual(good);
    expect(inner.readManifestCalls).toEqual([]);
  });

  test('a manifest that fails to parse is reported and never cached', async () => {
    const { inner, wrap, manifestDir } = await setup();
    await inner.putManifest('bad.gz.chunks.json', Buffer.from('{"not":"a manifest"}'));
    const store = wrap();
    const [relPath] = await store.listManifests();
    await expect(store.readManifestLiveChunkIds(relPath!)).rejects.toThrow();
    expect(await entries(manifestDir)).toEqual([]);
  });

  test('DEDUP_INDEX_CACHE=off reads every manifest and writes nothing', async () => {
    const { inner, wrap, cacheRoot, landOne } = await setup();
    await landOne('a.gz');
    const off = wrap({ DEDUP_INDEX_CACHE: 'off' });
    await readAllIds(off);
    await readAllIds(off);
    expect(inner.readManifestCalls).toHaveLength(2);
    expect(await entries(cacheRoot)).toEqual([]);
  });

  test('GC results match with and without the manifest cache; config delete removes entries', async () => {
    const { inner, wrap, cacheRoot, manifestDir, landOne } = await setup();
    await landOne('a.gz');
    await landOne('b.gz');
    await readAllIds(wrap());
    await fs.rm(path.join(inner.baseDir, 'a.gz.chunks.json'));

    // Dry comparison (min age keeps every object): identical accounting.
    const cached = await gcChunkStore({ store: wrap(), minAgeMs: 3_600_000, repack: false });
    const plain = await gcChunkStore({
      store: wrap({ DEDUP_INDEX_CACHE: 'off' }),
      minAgeMs: 3_600_000,
      repack: false,
    });
    expect(cached.skipped).toBe(false);
    expect(cached).toEqual(plain);
    expect(cached.deadBytes).toBeGreaterThan(0);

    expect(await entries(manifestDir)).toHaveLength(1);
    expect(await removeDedupIndexCache('cfg-m', { rootDir: cacheRoot })).toBe(true);
    expect(await entries(cacheRoot)).toEqual([]);
  });
});

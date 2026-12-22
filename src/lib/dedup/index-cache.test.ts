import { afterEach, describe, expect, test } from 'bun:test';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { gunzipSync, gzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import {
  IndexCachedChunkStore,
  createIndexCachedChunkStore,
  indexCacheIdentityHash,
  indexCacheLogLine,
  readIndexDecoded,
  removeDedupIndexCache,
  type DedupIndexCacheIdentity,
} from './index-cache';
import { landChunkedArtifact } from './land';
import { chunkManifestName } from './manifest';
import { materializeChunkedArtifact } from './materialize';
import { indexFileName } from './pack-index';
import { LocalChunkStore, createLocalChunkStore, type StoreObjectInfo } from './store';
import { createS3ChunkStore } from './store-s3';
import {
  createSshChunkStore,
  type ChunkSshCommandResult,
  type ChunkSshSession,
  type SshChunkStreamFile,
} from './store-ssh';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-index-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const IDENTITY: DedupIndexCacheIdentity = {
  kind: 's3',
  endpoint: 'https://s3.example.test',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'backups/job',
};

const ENV_ON: NodeJS.ProcessEnv = {};

function idx(n: number, encrypted = false): string {
  return indexFileName(n.toString(16).padStart(64, '0'), encrypted);
}

/** A "remote" store backed by a local dir that counts index reads and can inject ETags/errors. */
class CountingStore extends LocalChunkStore {
  readIndexCalls: string[] = [];
  failList = false;
  readonly etags = new Map<string, string>();
  zeroSizes = false;

  override async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    this.readIndexCalls.push(name);
    return super.readIndex(name, signal);
  }

  override async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    if (this.failList) throw new Error('listing failed');
    const list = await super.listIndexes(signal);
    return list.map((info) => ({
      ...info,
      ...(this.zeroSizes ? { size: 0 } : {}),
      ...(this.etags.has(info.name) ? { etag: this.etags.get(info.name)! } : {}),
    }));
  }
}

async function setup() {
  const dir = await tempDir();
  const inner = new CountingStore({ baseDir: path.join(dir, 'remote') });
  const cacheRoot = path.join(dir, 'cache');
  const wrap = (env: NodeJS.ProcessEnv = ENV_ON) =>
    createIndexCachedChunkStore(inner, {
      configId: 'cfg-1',
      identity: IDENTITY,
      rootDir: cacheRoot,
      env,
    });
  const cacheDir = path.join(cacheRoot, 'cfg-1', indexCacheIdentityHash(IDENTITY));
  return { dir, inner, wrap, cacheRoot, cacheDir };
}

async function cacheFiles(cacheDir: string): Promise<string[]> {
  return (await fs.readdir(cacheDir).catch(() => [] as string[]))
    .filter((name) => name !== '.last-used' && name !== 'manifests')
    .sort();
}

describe('IndexCachedChunkStore', () => {
  test('miss downloads and caches (0600); a later operation is served from the cache', async () => {
    const { inner, wrap, cacheDir } = await setup();
    await inner.putIndex(idx(1), Buffer.from('index-one'));

    const first = wrap();
    await first.listIndexes();
    expect(Buffer.from(await first.readIndex(idx(1))).toString()).toBe('index-one');
    expect(inner.readIndexCalls).toEqual([idx(1)]);
    expect(first.indexCacheStats()).toMatchObject({ listed: 1, cached: 0, downloaded: 1 });
    const files = await cacheFiles(cacheDir);
    expect(files).toHaveLength(1);
    expect(files[0]!.startsWith(`${idx(1)}~9~`)).toBe(true);
    const mode = (await fs.stat(path.join(cacheDir, files[0]!))).mode & 0o777;
    expect(mode).toBe(0o600);
    expect((await fs.stat(path.join(cacheDir, '.last-used'))).isFile()).toBe(true);

    const second = wrap();
    await second.listIndexes();
    expect(Buffer.from(await second.readIndex(idx(1))).toString()).toBe('index-one');
    expect(inner.readIndexCalls).toEqual([idx(1)]);
    expect(second.indexCacheLogLine()).toBe(
      'Index cache: 1 indexes (1 cached, 0 downloaded, 0 pruned)'
    );
  });

  test('size or ETag mismatch is a miss and refetches', async () => {
    const { inner, wrap, cacheDir } = await setup();
    inner.etags.set(idx(1), '"etag-a"');
    await inner.putIndex(idx(1), Buffer.from('aaaa'));
    const warm = wrap();
    await warm.listIndexes();
    await warm.readIndex(idx(1));
    expect(inner.readIndexCalls).toHaveLength(1);

    // Same size, new ETag (rewritten object): stale variant pruned, refetched.
    inner.etags.set(idx(1), '"etag-b"');
    await inner.putIndex(idx(1), Buffer.from('bbbb'));
    const etagChanged = wrap();
    await etagChanged.listIndexes();
    expect(etagChanged.indexCacheStats().pruned).toBe(1);
    expect(Buffer.from(await etagChanged.readIndex(idx(1))).toString()).toBe('bbbb');
    expect(inner.readIndexCalls).toHaveLength(2);

    // Different size: refetched again.
    await inner.putIndex(idx(1), Buffer.from('cccccc'));
    const sizeChanged = wrap();
    await sizeChanged.listIndexes();
    expect(Buffer.from(await sizeChanged.readIndex(idx(1))).toString()).toBe('cccccc');
    expect(inner.readIndexCalls).toHaveLength(3);
    expect(await cacheFiles(cacheDir)).toHaveLength(1);

    // And the new copy is now a hit.
    const hit = wrap();
    await hit.listIndexes();
    await hit.readIndex(idx(1));
    expect(inner.readIndexCalls).toHaveLength(3);
  });

  test('a corrupt cached entry is dropped and re-read from the store once', async () => {
    const { inner, wrap, cacheDir } = await setup();
    await inner.putIndex(idx(1), Buffer.from('{"ok":1}'));
    const warm = wrap();
    await warm.listIndexes();
    await warm.readIndex(idx(1));
    const [file] = await cacheFiles(cacheDir);
    // Same size, garbage bytes.
    await fs.writeFile(path.join(cacheDir, file!), '{"ok":1x');

    const store = wrap();
    await store.listIndexes();
    const decoded = await readIndexDecoded(store, idx(1), (bytes) =>
      JSON.parse(Buffer.from(bytes).toString())
    );
    expect(decoded).toEqual({ ok: 1 });
    expect(inner.readIndexCalls).toHaveLength(2);
    expect(store.indexCacheStats()).toMatchObject({ cached: 1, downloaded: 1, healed: 1 });
    expect(store.indexCacheLogLine()).toContain('1 re-read after a bad cached copy');
    // The cache now holds the good copy again.
    expect(
      (await fs.readFile(path.join(cacheDir, (await cacheFiles(cacheDir))[0]!))).toString()
    ).toBe('{"ok":1}');
  });

  test('a decode failure on downloaded bytes is reported without a retry', async () => {
    const { inner, wrap } = await setup();
    await inner.putIndex(idx(1), Buffer.from('not json'));
    const store = wrap();
    await store.listIndexes();
    const error = await readIndexDecoded(store, idx(1), (bytes) =>
      JSON.parse(Buffer.from(bytes).toString())
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyntaxError);
    expect(inner.readIndexCalls).toHaveLength(1);
  });

  test('putIndex writes through (adopted on the next listing) and deleteIndexes deletes through', async () => {
    const { inner, wrap, cacheDir } = await setup();
    const writer = wrap();
    await writer.putIndex(idx(2), Buffer.from('written'));
    expect(await cacheFiles(cacheDir)).toEqual([`${idx(2)}~7~put`]);

    const reader = wrap();
    await reader.listIndexes();
    expect(Buffer.from(await reader.readIndex(idx(2))).toString()).toBe('written');
    expect(inner.readIndexCalls).toEqual([]);
    const adopted = await cacheFiles(cacheDir);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]!.endsWith('~put')).toBe(false);

    await reader.deleteIndexes([idx(2)]);
    expect(await cacheFiles(cacheDir)).toEqual([]);
    expect(await inner.listIndexes()).toEqual([]);
  });

  test('prunes only after a complete listing, never on a listing error', async () => {
    const { inner, wrap, cacheDir } = await setup();
    await inner.putIndex(idx(1), Buffer.from('one'));
    await inner.putIndex(idx(2), Buffer.from('two'));
    const warm = wrap();
    await warm.listIndexes();
    await warm.readIndex(idx(1));
    await warm.readIndex(idx(2));
    expect(await cacheFiles(cacheDir)).toHaveLength(2);

    await inner.deleteIndexes([idx(2)]);
    inner.failList = true;
    const failing = wrap();
    await expect(failing.listIndexes()).rejects.toThrow('listing failed');
    expect(await cacheFiles(cacheDir)).toHaveLength(2);

    inner.failList = false;
    const ok = wrap();
    await ok.listIndexes();
    expect(ok.indexCacheStats().pruned).toBe(1);
    const remaining = await cacheFiles(cacheDir);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.startsWith(idx(1))).toBe(true);
  });

  test('DEDUP_INDEX_CACHE=off is a pure pass-through', async () => {
    const { inner, wrap, cacheRoot } = await setup();
    await inner.putIndex(idx(1), Buffer.from('one'));
    for (let i = 0; i < 2; i += 1) {
      const store = wrap({ DEDUP_INDEX_CACHE: 'off' });
      await store.listIndexes();
      await store.readIndex(idx(1));
      await store.putIndex(idx(3), Buffer.from('three'));
      expect(store.cacheDir).toBeNull();
      expect(store.indexCacheLogLine()).toBe('Index cache: disabled (DEDUP_INDEX_CACHE=off)');
    }
    expect(inner.readIndexCalls).toEqual([idx(1), idx(1)]);
    await expect(fs.stat(cacheRoot)).rejects.toThrow();
  });

  test('a vanished cache file is a miss, not an error', async () => {
    const { inner, wrap, cacheDir } = await setup();
    await inner.putIndex(idx(1), Buffer.from('one'));
    const store = wrap();
    await store.listIndexes();
    await store.readIndex(idx(1));
    await fs.rm(cacheDir, { recursive: true, force: true });
    expect(Buffer.from(await store.readIndex(idx(1))).toString()).toBe('one');
    expect(inner.readIndexCalls).toHaveLength(2);
  });

  test('unlisted names and size-0 listings (SSH without stat) are never cached', async () => {
    const { inner, wrap, cacheDir } = await setup();
    await inner.putIndex(idx(1), Buffer.from('one'));
    const unlisted = wrap();
    await unlisted.readIndex(idx(1));
    expect(await cacheFiles(cacheDir)).toEqual([]);

    inner.zeroSizes = true;
    const zero = wrap();
    await zero.listIndexes();
    await zero.readIndex(idx(1));
    await zero.readIndex(idx(1));
    expect(inner.readIndexCalls).toHaveLength(3);
    expect(await cacheFiles(cacheDir)).toEqual([]);
  });

  test('a cache dir that cannot be created degrades to pass-through', async () => {
    const { dir, inner } = await setup();
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, 'not a dir');
    await inner.putIndex(idx(1), Buffer.from('one'));
    const store = createIndexCachedChunkStore(inner, {
      configId: 'cfg-1',
      identity: IDENTITY,
      rootDir: blocker,
      env: ENV_ON,
    });
    await store.listIndexes();
    expect(Buffer.from(await store.readIndex(idx(1))).toString()).toBe('one');
  });

  test('removeDedupIndexCache removes the config dir; local stores have no cache line', async () => {
    const { inner, wrap, cacheRoot } = await setup();
    await inner.putIndex(idx(1), Buffer.from('one'));
    const store = wrap();
    await store.listIndexes();
    await store.readIndex(idx(1));
    expect(await fs.readdir(cacheRoot)).toEqual(['cfg-1']);
    await removeDedupIndexCache('cfg-1', { rootDir: cacheRoot });
    expect(await fs.readdir(cacheRoot)).toEqual([]);
    expect(indexCacheLogLine(createLocalChunkStore({ baseDir: cacheRoot }))).toBeNull();
    expect(indexCacheLogLine(store)).toContain('Index cache:');
    await expect(removeDedupIndexCache('../x', { rootDir: cacheRoot })).rejects.toThrow();
  });

  test('destination identity normalizes trailing slashes and dot segments', () => {
    expect(
      indexCacheIdentityHash({ ...IDENTITY, prefix: '/backups/./job/' })
    ).toBe(indexCacheIdentityHash(IDENTITY));
    expect(
      indexCacheIdentityHash({ ...IDENTITY, endpoint: 'HTTPS://S3.example.test/' })
    ).toBe(indexCacheIdentityHash(IDENTITY));
    expect(indexCacheIdentityHash({ ...IDENTITY, bucket: 'other' })).not.toBe(
      indexCacheIdentityHash(IDENTITY)
    );
    const ssh: DedupIndexCacheIdentity = {
      kind: 'ssh',
      serverId: 's1',
      host: 'h',
      port: 22,
      basePath: '/srv/b/',
    };
    expect(indexCacheIdentityHash({ ...ssh, basePath: '/srv//b' })).toBe(
      indexCacheIdentityHash(ssh)
    );
    expect(indexCacheIdentityHash({ ...ssh, port: 2222 })).not.toBe(indexCacheIdentityHash(ssh));
  });
});

// ---------------------------------------------------------------------------
// Integration: real S3/SSH chunk stores over fakes.

type StoredObject = { body: Buffer; lastModified: Date };

class FakeS3Client {
  readonly objects = new Map<string, StoredObject>();
  indexGets = 0;
  manifestGets = 0;

  destroy(): void {}

  async send(command: any): Promise<any> {
    if (command instanceof PutObjectCommand) {
      const raw = command.input.Body;
      let body: Buffer;
      if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
        body = Buffer.from(raw);
      } else if (raw && typeof raw[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = [];
        for await (const piece of raw as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(piece));
        body = Buffer.concat(chunks);
      } else {
        throw new Error('Unsupported PutObject Body');
      }
      this.objects.set(command.input.Key, { body, lastModified: new Date() });
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const key: string = command.input.Key;
      const obj = this.objects.get(key);
      if (!obj) {
        throw Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        });
      }
      if (key.includes('/.lazybackup-chunks/index/')) this.indexGets += 1;
      if (key.endsWith('.chunks.json')) this.manifestGets += 1;
      let bytes = obj.body;
      if (command.input.Range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range)!;
        bytes = obj.body.subarray(Number(match[1]), Number(match[2]) + 1);
      }
      const body = new Uint8Array(bytes);
      return {
        ContentLength: body.length,
        Body: {
          transformToByteArray: async () => new Uint8Array(body),
          transformToWebStream: () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(body);
                controller.close();
              },
            }),
        },
      };
    }
    if (command instanceof ListObjectsV2Command) {
      const prefix: string = command.input.Prefix ?? '';
      const delimiter: string | undefined = command.input.Delimiter;
      const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const contents: any[] = [];
      const prefixes = new Set<string>();
      for (const key of keys) {
        const rest = key.slice(prefix.length);
        const cut = delimiter ? rest.indexOf(delimiter) : -1;
        if (cut >= 0) {
          prefixes.add(prefix + rest.slice(0, cut + delimiter!.length));
          continue;
        }
        const obj = this.objects.get(key)!;
        contents.push({
          Key: key,
          Size: obj.body.length,
          LastModified: obj.lastModified,
          ETag: `"${createHash('md5').update(obj.body).digest('hex')}"`,
        });
      }
      return {
        Contents: contents,
        CommonPrefixes: [...prefixes].map((p) => ({ Prefix: p })),
        IsTruncated: false,
      };
    }
    if (command instanceof DeleteObjectsCommand) {
      for (const o of command.input.Delete?.Objects ?? []) if (o.Key) this.objects.delete(o.Key);
      return { Errors: [] };
    }
    if (command instanceof HeadObjectCommand) {
      const obj = this.objects.get(command.input.Key);
      if (!obj) {
        throw Object.assign(new Error('NotFound'), {
          name: 'NotFound',
          $metadata: { httpStatusCode: 404 },
        });
      }
      return { ContentLength: obj.body.length };
    }
    throw new Error(`Unexpected S3 command ${command?.constructor?.name}`);
  }
}

const PROFILE = {
  endpoint: 'https://s3.example.test',
  region: 'us-east-1',
  bucket: 'bucket',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  forcePathStyle: true,
};

function s3Store(
  fake: FakeS3Client,
  cacheRoot: string,
  env: NodeJS.ProcessEnv = ENV_ON
): IndexCachedChunkStore {
  return createIndexCachedChunkStore(
    createS3ChunkStore({
      profile: PROFILE,
      prefix: 'backups/job',
      createClient: async () => fake as unknown as S3Client,
    }),
    {
      configId: 'cfg-s3',
      identity: { kind: 's3', ...PROFILE, prefix: 'backups/job' },
      rootDir: cacheRoot,
      env,
    }
  );
}

async function gzFile(dir: string, name: string, data: Buffer): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, gzipSync(data, { level: 1 }));
  return file;
}

async function land(store: IndexCachedChunkStore, file: string, archive: string) {
  return landChunkedArtifact({
    localFilePath: file,
    archiveName: archive,
    store,
    manifestRelPath: chunkManifestName(archive),
    encryption: null,
    packTargetBytes: 300 * 1024,
  });
}

async function restore(
  store: IndexCachedChunkStore,
  landed: Awaited<ReturnType<typeof land>>,
  outDir: string
): Promise<Buffer> {
  const out = await materializeChunkedArtifact({
    store,
    manifestRelPath: landed.manifestRelPath,
    expectedManifestSha256: landed.manifestSha256,
    manifestBytes: landed.manifestBytes,
    outputDir: outDir,
  });
  return gunzipSync(await fs.readFile(out.localPath));
}

describe('index cache over S3 (fake client)', () => {
  test('second landing, restore plan and GC/repack read zero old indexes from S3', async () => {
    const dir = await tempDir();
    const cacheRoot = path.join(dir, 'cache');
    const fake = new FakeS3Client();
    const shared = randomBytes(900 * 1024);
    const deadPart = randomBytes(2 * 1024 * 1024);

    // Run 1: shared + dead data in one manifest (several packs).
    const run1Store = s3Store(fake, cacheRoot);
    const landed1 = await land(
      run1Store,
      await gzFile(dir, 'one.gz', Buffer.concat([shared, deadPart])),
      'one.gz'
    );
    await run1Store.dispose();
    const indexCount = [...fake.objects.keys()].filter((k) => k.includes('/index/')).length;
    expect(indexCount).toBeGreaterThan(2);

    // Run 2: a fresh store (new process/operation) lists and reads every index.
    fake.indexGets = 0;
    const run2Store = s3Store(fake, cacheRoot);
    const landed2 = await land(run2Store, await gzFile(dir, 'two.gz', shared), 'two.gz');
    expect(fake.indexGets).toBe(0);
    expect(run2Store.indexCacheStats().cached).toBe(indexCount);
    expect(run2Store.indexCacheLogLine()).toBe(
      `Index cache: ${indexCount} indexes (${indexCount} cached, 0 downloaded, 0 pruned)`
    );
    expect(landed2.stats.reusedChunks).toBeGreaterThan(0);

    // Restore plan of run 1 through yet another store: no index GETs, bytes intact.
    const restoreStore = s3Store(fake, cacheRoot);
    expect(
      (await restore(restoreStore, landed1, path.join(dir, 'out1'))).equals(
        Buffer.concat([shared, deadPart])
      )
    ).toBe(true);
    expect(fake.indexGets).toBe(0);

    // Drop manifest 1 and GC: dead packs/indexes go, repack rewrites mixed packs.
    fake.objects.delete(`backups/job/${chunkManifestName('one.gz')}`);
    const gcStore = s3Store(fake, cacheRoot);
    const gc = await gcChunkStore({ store: gcStore, minAgeMs: 0 });
    expect(gc.skipped).toBe(false);
    expect(gc.deletedIndexes + gc.repackedPacks).toBeGreaterThan(0);
    expect(fake.indexGets).toBe(0);
    expect(gcStore.indexCacheStats().manifestReads).toBe(1);
    expect(gcStore.indexCacheStats().manifestBytes).toBe(landed2.manifestBytes.byteLength);

    // After GC: the cache mirrors the store (deleted indexes gone, repacked
    // ones adopted) and run 2 still restores without downloading indexes.
    const afterStore = s3Store(fake, cacheRoot);
    expect(
      (await restore(afterStore, landed2, path.join(dir, 'out2'))).equals(shared)
    ).toBe(true);
    expect(fake.indexGets).toBe(0);
    const cacheDir = path.join(
      cacheRoot,
      'cfg-s3',
      indexCacheIdentityHash({ kind: 's3', ...PROFILE, prefix: 'backups/job' })
    );
    const remoteIndexes = [...fake.objects.keys()]
      .filter((k) => k.includes('/index/'))
      .map((k) => k.split('/').pop()!)
      .sort();
    const cachedIndexes = (await cacheFiles(cacheDir)).map((f) => f.split('~')[0]!).sort();
    expect(cachedIndexes).toEqual(remoteIndexes);
  });

  test('a corrupted cached index never breaks a landing or a restore', async () => {
    const dir = await tempDir();
    const cacheRoot = path.join(dir, 'cache');
    const fake = new FakeS3Client();
    const data = randomBytes(700 * 1024);
    const first = s3Store(fake, cacheRoot);
    const landed = await land(first, await gzFile(dir, 'a.gz', data), 'a.gz');
    const cacheDir = path.join(
      cacheRoot,
      'cfg-s3',
      indexCacheIdentityHash({ kind: 's3', ...PROFILE, prefix: 'backups/job' })
    );
    for (const file of await cacheFiles(cacheDir)) {
      const full = path.join(cacheDir, file);
      const size = (await fs.stat(full)).size;
      await fs.writeFile(full, Buffer.alloc(size, 0x41));
    }
    fake.indexGets = 0;
    const restoreStore = s3Store(fake, cacheRoot);
    expect((await restore(restoreStore, landed, path.join(dir, 'out'))).equals(data)).toBe(true);
    const files = await cacheFiles(cacheDir);
    expect(fake.indexGets).toBe(files.length);
    expect(restoreStore.indexCacheStats().healed).toBe(files.length);

    // A landing after the heal is fully cached again and dedups everything.
    fake.indexGets = 0;
    const again = s3Store(fake, cacheRoot);
    const relanded = await land(again, await gzFile(dir, 'b.gz', data), 'b.gz');
    expect(fake.indexGets).toBe(0);
    expect(relanded.stats.newChunks).toBe(0);
  });
});

describe('manifest cache over S3 (fake client)', () => {
  test('GC downloads only new manifests, prunes deleted ones, heals and matches an uncached GC', async () => {
    const dir = await tempDir();
    const cacheRoot = path.join(dir, 'cache');
    const fake = new FakeS3Client();
    const shared = randomBytes(600 * 1024);
    const manifestDir = path.join(
      cacheRoot,
      'cfg-s3',
      indexCacheIdentityHash({ kind: 's3', ...PROFILE, prefix: 'backups/job' }),
      'manifests'
    );
    const landRun = async (archive: string, data: Buffer) => {
      const store = s3Store(fake, cacheRoot);
      await land(store, await gzFile(dir, archive, data), archive);
      await store.dispose();
    };
    const gc = async (target: FakeS3Client = fake, env: NodeJS.ProcessEnv = ENV_ON) => {
      const store = s3Store(target, cacheRoot, env);
      const result = await gcChunkStore({ store, minAgeMs: 0 });
      await store.dispose();
      expect(result.skipped).toBe(false);
      return { result, stats: store.indexCacheStats() };
    };

    await landRun('a.gz', Buffer.concat([shared, randomBytes(1024 * 1024)]));
    await landRun('b.gz', shared);

    // First GC downloads both manifests and caches their ids.
    fake.manifestGets = 0;
    const first = await gc();
    expect(first.stats).toMatchObject({ manifestListed: 2, manifestReads: 2, manifestCached: 0 });
    expect(fake.manifestGets).toBe(2);
    expect((await fs.readdir(manifestDir)).length).toBe(2);

    // Nothing changed: zero manifest downloads.
    fake.manifestGets = 0;
    const second = await gc();
    expect(fake.manifestGets).toBe(0);
    expect(second.stats).toMatchObject({ manifestReads: 0, manifestCached: 2 });

    // A new run: only its manifest is downloaded.
    await landRun('c.gz', Buffer.concat([shared, randomBytes(200 * 1024)]));
    fake.manifestGets = 0;
    const third = await gc();
    expect(fake.manifestGets).toBe(1);
    expect(third.stats).toMatchObject({ manifestReads: 1, manifestCached: 2 });

    // Retention drops manifest a: its entry is pruned, and the cached GC does
    // exactly what an uncached GC does on an identical copy of the bucket.
    fake.objects.delete(`backups/job/${chunkManifestName('a.gz')}`);
    const twin = new FakeS3Client();
    for (const [key, obj] of fake.objects) twin.objects.set(key, { ...obj });
    fake.manifestGets = 0;
    const cached = await gc();
    const plain = await gc(twin, { DEDUP_INDEX_CACHE: 'off' });
    expect(fake.manifestGets).toBe(0);
    expect(twin.manifestGets).toBe(2);
    expect(cached.stats).toMatchObject({ manifestReads: 0, manifestCached: 2, manifestPruned: 1 });
    expect(plain.stats).toMatchObject({ manifestReads: 2, manifestCached: 0 });
    expect(cached.result).toEqual(plain.result);
    expect(cached.result.deletedPacks + cached.result.repackedPacks).toBeGreaterThan(0);
    expect([...fake.objects.keys()].sort()).toEqual([...twin.objects.keys()].sort());
    expect((await fs.readdir(manifestDir)).length).toBe(2);

    // A corrupted entry heals: dropped, re-downloaded once, rewritten.
    const [victim] = await fs.readdir(manifestDir);
    await fs.writeFile(path.join(manifestDir, victim!), Buffer.from('garbage'));
    fake.manifestGets = 0;
    const healed = await gc();
    expect(fake.manifestGets).toBe(1);
    expect(healed.stats).toMatchObject({ manifestHealed: 1, manifestReads: 1, manifestCached: 1 });
    fake.manifestGets = 0;
    await gc();
    expect(fake.manifestGets).toBe(0);
  });
});

/** Minimal remote host fake: every command runs with `sh -c` in a temp HOME. */
function createFakeRemote(homeDir: string) {
  const streamCalls: string[] = [];
  const env = { ...process.env, HOME: homeDir };
  const session: ChunkSshSession = {
    async execCommand(command, options): Promise<ChunkSshCommandResult> {
      return new Promise((resolve, reject) => {
        const wantsStdin = options?.stdin !== undefined || options?.stdinPath !== undefined;
        const child = spawn('sh', ['-c', command], {
          env,
          stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
        child.stdin?.on('error', () => {});
        if (options?.stdinPath) createReadStream(options.stdinPath).pipe(child.stdin!);
        else if (options?.stdin !== undefined) child.stdin?.end(options.stdin);
        child.on('error', reject);
        child.on('close', (code, signal) =>
          resolve({
            code,
            signal,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
          })
        );
      });
    },
  };
  const streamFile: SshChunkStreamFile = async ({ remoteCommand, outputPath, stdin }) => {
    streamCalls.push(remoteCommand);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const child = spawn('sh', ['-c', remoteCommand], {
      env,
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.on('error', () => {});
    if (stdin !== undefined) child.stdin?.end(stdin);
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    await pipeline(child.stdout, createWriteStream(outputPath));
    const code = await exited;
    if (code !== 0) {
      throw new Error(`SSH command failed: ${Buffer.concat(stderr).toString('utf8').trim()}`);
    }
    return { bytes: (await fs.stat(outputPath)).size, stderr: '' };
  };
  return { session, streamFile, streamCalls };
}

describe('index cache over SSH (sh fake remote)', () => {
  test('second landing and restore read zero old indexes over SSH', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const cacheRoot = path.join(dir, 'cache');
    const remote = createFakeRemote(homeDir);
    const identity: DedupIndexCacheIdentity = {
      kind: 'ssh',
      serverId: 'srv-1',
      host: 'example.test',
      port: 22,
      basePath: '~/backups',
    };
    const makeStore = () =>
      createIndexCachedChunkStore(
        createSshChunkStore({
          session: remote.session,
          basePath: '~/backups',
          commandTarget: {
            username: 'backup',
            host: 'example.test',
            port: 22,
            identityKeyPath: '/tmp/fake-identity',
          },
          streamFile: remote.streamFile,
        }),
        { configId: 'cfg-ssh', identity, rootDir: cacheRoot, env: ENV_ON }
      );
    const indexReads = () => remote.streamCalls.filter((c) => c.includes('/index/')).length;

    const data = randomBytes(800 * 1024);
    const landed1 = await land(makeStore(), await gzFile(dir, 'a.gz', data), 'a.gz');
    const before = indexReads();

    const second = makeStore();
    const landed2 = await land(second, await gzFile(dir, 'b.gz', data), 'b.gz');
    expect(indexReads()).toBe(before);
    expect(landed2.stats.newChunks).toBe(0);
    expect(second.indexCacheStats().downloaded).toBe(0);
    expect(second.indexCacheStats().cached).toBeGreaterThan(1);

    expect((await restore(makeStore(), landed1, path.join(dir, 'out'))).equals(data)).toBe(true);
    expect(indexReads()).toBe(before);
  });

  test('second GC reads zero manifests over SSH; a rewritten manifest is a miss', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const cacheRoot = path.join(dir, 'cache');
    const remote = createFakeRemote(homeDir);
    const identity: DedupIndexCacheIdentity = {
      kind: 'ssh',
      serverId: 'srv-1',
      host: 'example.test',
      port: 22,
      basePath: '~/backups',
    };
    const makeStore = () =>
      createIndexCachedChunkStore(
        createSshChunkStore({
          session: remote.session,
          basePath: '~/backups',
          commandTarget: {
            username: 'backup',
            host: 'example.test',
            port: 22,
            identityKeyPath: '/tmp/fake-identity',
          },
          streamFile: remote.streamFile,
        }),
        { configId: 'cfg-ssh', identity, rootDir: cacheRoot, env: ENV_ON }
      );
    const manifestReads = () =>
      remote.streamCalls.filter((c) => c.includes('.chunks.json')).length;
    const runGc = async () => {
      const store = makeStore();
      const result = await gcChunkStore({ store, minAgeMs: 0 });
      expect(result.skipped).toBe(false);
      return store.indexCacheStats();
    };

    const data = randomBytes(500 * 1024);
    await land(makeStore(), await gzFile(dir, 'a.gz', data), 'a.gz');
    await land(makeStore(), await gzFile(dir, 'b.gz', data), 'b.gz');

    const infos = await createSshChunkStore({
      session: remote.session,
      basePath: '~/backups',
      commandTarget: { username: 'backup', host: 'example.test', port: 22, identityKeyPath: '/x' },
      streamFile: remote.streamFile,
    }).listManifestInfos();
    expect(infos.map((info) => info.name)).toEqual(['a.gz.chunks.json', 'b.gz.chunks.json']);
    expect(infos.every((info) => info.size > 0 && typeof info.inode === 'number')).toBe(true);

    const before = manifestReads();
    expect(await runGc()).toMatchObject({ manifestReads: 2, manifestCached: 0 });
    expect(manifestReads()).toBe(before + 2);
    expect(await runGc()).toMatchObject({ manifestReads: 0, manifestCached: 2 });
    expect(manifestReads()).toBe(before + 2);

    // Same archive name landed again (non-versioned destination): the
    // temp + mv rewrite changes the inode/mtime, so only that one is re-read.
    await land(makeStore(), await gzFile(dir, 'b2.gz', randomBytes(300 * 1024)), 'b.gz');
    expect(await runGc()).toMatchObject({ manifestReads: 1, manifestCached: 1, manifestPruned: 1 });
  });
});

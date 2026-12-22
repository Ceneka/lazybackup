import { afterEach, describe, expect, test } from 'bun:test';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { promisify } from 'util';
import { readDedupCatalog } from '@/lib/dedup/catalog';
import { landChunkedArtifact } from '@/lib/dedup/land';
import { chunkManifestName, parseChunkManifest } from '@/lib/dedup/manifest';
import { materializeChunkedArtifact } from '@/lib/dedup/materialize';
import { createLocalChunkStore, type LocalChunkStore } from '@/lib/dedup/store';
import { createIncrementalPathProducer } from './incremental-dedup-path';
import {
  buildS3SourceListing,
  createS3PathSourceAdapter,
  s3KeyToRelPath,
  type S3ReadAheadOptions,
} from './s3-path-source';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3src-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function bytes(size: number, seed: number): Buffer {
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

type FakeObject = { body: Buffer; lastModified: Date; etag: string };

function etagOf(body: Buffer): string {
  return `"${createHash('md5').update(body).digest('hex')}"`;
}

function s3Error(name: string, status: number): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
}

class FakeS3 {
  readonly objects = new Map<string, FakeObject>();
  pageSize = 2;
  getKeys: string[] = [];
  activeGets = 0;
  maxActiveGets = 0;
  abortedGets = 0;
  /** Called before a GetObject is answered (mutate objects to simulate races). */
  beforeGet: ((key: string, ifMatch: string | undefined) => void | Promise<void>) | null = null;
  getDelay: ((key: string) => number) | null = null;
  /** Override the body returned for a key (e.g. truncated). */
  bodyOverride: ((key: string, body: Buffer) => Buffer) | null = null;
  getError: ((key: string) => Error | null) | null = null;

  put(key: string, body: Buffer | string, lastModifiedMs = 1_700_000_000_123): void {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    this.objects.set(key, {
      body: buf,
      lastModified: new Date(lastModifiedMs),
      etag: etagOf(buf),
    });
  }

  async send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any> {
    if (command instanceof ListObjectsV2Command) {
      const prefix = command.input.Prefix ?? '';
      const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = command.input.ContinuationToken ? Number(command.input.ContinuationToken) : 0;
      const page = keys.slice(start, start + this.pageSize);
      const next = start + this.pageSize;
      return {
        Contents: page.map((key) => {
          const obj = this.objects.get(key)!;
          return {
            Key: key,
            Size: obj.body.length,
            LastModified: obj.lastModified,
            ETag: obj.etag,
          };
        }),
        IsTruncated: next < keys.length,
        NextContinuationToken: next < keys.length ? String(next) : undefined,
      };
    }
    if (command instanceof GetObjectCommand) {
      const key = command.input.Key as string;
      const ifMatch = command.input.IfMatch as string | undefined;
      this.getKeys.push(key);
      this.activeGets += 1;
      this.maxActiveGets = Math.max(this.maxActiveGets, this.activeGets);
      try {
        const delay = this.getDelay?.(key) ?? 0;
        if (delay > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delay);
            options?.abortSignal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                this.abortedGets += 1;
                reject(s3Error('AbortError', 0));
              },
              { once: true }
            );
          });
        }
        await this.beforeGet?.(key, ifMatch);
        const injected = this.getError?.(key);
        if (injected) throw injected;
        const obj = this.objects.get(key);
        if (!obj) throw s3Error('NoSuchKey', 404);
        if (ifMatch && ifMatch !== obj.etag) throw s3Error('PreconditionFailed', 412);
        const body = this.bodyOverride ? this.bodyOverride(key, obj.body) : obj.body;
        // GetObject Last-Modified is an HTTP date (second precision).
        const lastModified = new Date(Math.floor(obj.lastModified.getTime() / 1000) * 1000);
        return {
          Body: Readable.from(
            (function* () {
              for (let offset = 0; offset < body.length; offset += 7000) {
                yield body.subarray(offset, Math.min(offset + 7000, body.length));
              }
            })()
          ),
          ContentLength: obj.body.length,
          ETag: obj.etag,
          LastModified: lastModified,
        };
      } finally {
        this.activeGets -= 1;
      }
    }
    throw new Error(`Unexpected command ${command?.constructor?.name}`);
  }
}

async function runS3Incremental(options: {
  fake: FakeS3;
  store: LocalChunkStore;
  catalogDir: string;
  prefix?: string;
  excludePatterns?: string[];
  readAhead?: S3ReadAheadOptions;
}) {
  const prefix = options.prefix ?? 'data/src';
  const adapter = createS3PathSourceAdapter({
    client: options.fake,
    bucket: 'bkt',
    prefix,
    readAhead: options.readAhead,
  });
  const excludePatterns = options.excludePatterns ?? [];
  const listing = await adapter.list({ excludePatterns });
  const producer = createIncrementalPathProducer({
    configId: 'cfg-s3',
    rootName: 'src',
    destinationKey: 'local:/dest',
    adapter,
    listing,
    excludePatterns,
    sourceKind: 's3',
    sourceServerId: 's3:prof|http://minio|bkt',
    sourcePath: prefix,
    catalog: { catalogDir: options.catalogDir },
  });
  const factory = producer.factory({ keyFingerprint: 'plain', encrypted: false });
  const archiveName = 'src.tar.gz';
  const landed = await landChunkedArtifact({
    input: { kind: 'members', produce: factory.produce, extraLog: factory.extraLog },
    archiveName,
    store: options.store,
    manifestRelPath: chunkManifestName(archiveName),
    encryption: null,
  });
  const commitWarning = await producer.commitCatalog();
  return { landed, commitWarning, listing };
}

async function materializeAndExtract(
  store: LocalChunkStore,
  manifestBytes: Buffer,
  outDir: string
): Promise<string> {
  const manifest = parseChunkManifest(manifestBytes);
  const out = await materializeChunkedArtifact({
    store,
    manifestRelPath: `${manifest.archive}.chunks.json`,
    outputDir: path.join(outDir, 'archive'),
  });
  const extractDir = path.join(outDir, 'extract');
  await fs.mkdir(extractDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', out.localPath, '-C', extractDir]);
  return extractDir;
}

async function readTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out[`${childRel}/`] = 'dir';
        await walk(full, childRel);
      } else {
        out[childRel] = createHash('sha256').update(await fs.readFile(full)).digest('hex');
      }
    }
  };
  await walk(root, '');
  return out;
}

function expectedTree(fake: FakeS3, prefix: string, skip: (rel: string) => boolean = () => false) {
  const out: Record<string, string> = {};
  for (const [key, obj] of fake.objects) {
    if (!key.startsWith(`${prefix}/`) || key.endsWith('/')) continue;
    const rel = s3KeyToRelPath(key, prefix)!;
    if (skip(rel)) continue;
    out[rel] = createHash('sha256').update(obj.body).digest('hex');
    const segments = rel.split('/');
    for (let i = 1; i < segments.length; i += 1) out[`${segments.slice(0, i).join('/')}/`] = 'dir';
  }
  return out;
}

describe('S3 source listing → archive members', () => {
  test('maps nested keys like the classic download, synthesizes dirs and applies excludes', () => {
    const objects = [
      { key: 'p/a.txt', size: 1, lastModifiedMs: 1_700_000_001_900, etag: '"e1"' },
      { key: 'p/sub/deep/b.bin', size: 2, lastModifiedMs: 1_700_000_005_000, etag: '"e2"' },
      { key: 'p/sub/c.log', size: 3, lastModifiedMs: 1_700_000_009_000, etag: '"e3"' },
      { key: 'p/./dot.txt', size: 4, lastModifiedMs: 1_700_000_002_000, etag: '"e4"' },
      { key: 'p/x//y.txt', size: 5, lastModifiedMs: 1_700_000_003_000, etag: '"e5"' },
      { key: 'p/cache/tmp.bin', size: 6, lastModifiedMs: 1_700_000_020_000, etag: '"e6"' },
      { key: 'p/ünï cödé/ø.txt', size: 7, lastModifiedMs: 1_700_000_004_000, etag: '"e7"' },
      { key: 'p/x/y.txt', size: 8, lastModifiedMs: 1_700_000_003_500, etag: '"e8"' },
    ];
    const { listing } = buildS3SourceListing({
      bucket: 'bkt',
      prefix: '/p/',
      objects,
      excludePatterns: ['*.log', 'cache/'],
    });
    expect(listing.entries.map((e) => `${e.type}:${e.relPath}`)).toEqual([
      'f:a.txt',
      'f:dot.txt',
      'd:sub',
      'd:sub/deep',
      'f:sub/deep/b.bin',
      'd:x',
      'f:x/y.txt',
      'd:ünï cödé',
      'f:ünï cödé/ø.txt',
    ]);
    expect(listing.root).toMatchObject({ relPath: '', type: 'd', mode: 0o755, uid: 0, gid: 0, uname: '', gname: '' });
    // Root: newest included descendant (cache/ and *.log are excluded).
    expect(listing.root.mtime).toBe('1700000005');
    const byRel = new Map(listing.entries.map((e) => [e.relPath, e]));
    expect(byRel.get('a.txt')).toMatchObject({ size: 1, mtime: '1700000001', mode: 0o644, ino: 'e1', ctime: '' });
    // sub/ only has deep/b.bin included (c.log excluded).
    expect(byRel.get('sub')!.mtime).toBe('1700000005');
    // Duplicate mapping: the later listed key wins (classic overwrite).
    expect(byRel.get('x/y.txt')).toMatchObject({ size: 8, ino: 'e8' });
    expect(listing.notes.join('\n')).toContain('1 paths have more than one object key');
    expect(listing.objectCount).toBe(8);
    expect(listing.excludedCount).toBe(2);
  });

  test('directory mtimes are deterministic for an unchanged listing', () => {
    const objects = [
      { key: 'p/b/2', size: 1, lastModifiedMs: 1_700_000_002_000, etag: '"2"' },
      { key: 'p/b/1', size: 1, lastModifiedMs: 1_700_000_001_000, etag: '"1"' },
    ];
    const first = buildS3SourceListing({ bucket: 'b', prefix: 'p', objects });
    const second = buildS3SourceListing({ bucket: 'b', prefix: 'p', objects: [...objects].reverse() });
    expect(second.listing.entries).toEqual(first.listing.entries);
    expect(second.listing.root).toEqual(first.listing.root);
    // An excluded-only directory falls back to its newest descendant.
    const excluded = buildS3SourceListing({ bucket: 'b', prefix: 'p', objects, excludePatterns: ['1', '2'] });
    expect(excluded.listing.entries.map((e) => e.relPath)).toEqual(['b']);
    expect(excluded.listing.entries[0]!.mtime).toBe('1700000002');
  });

  test('refuses escapes and file/folder conflicts and reports an empty prefix', () => {
    expect(() =>
      buildS3SourceListing({
        bucket: 'b',
        prefix: 'p',
        objects: [{ key: 'p/../evil', size: 1, lastModifiedMs: 0, etag: '' }],
      })
    ).toThrow(/Unsafe S3 object key "p\/..\/evil".*traversal/);
    expect(() =>
      buildS3SourceListing({
        bucket: 'b',
        prefix: 'p',
        objects: [
          { key: 'p/a', size: 1, lastModifiedMs: 0, etag: '' },
          { key: 'p/a/b', size: 1, lastModifiedMs: 0, etag: '' },
        ],
      })
    ).toThrow(/both an object and a folder at "a"/);
    expect(() => buildS3SourceListing({ bucket: 'b', prefix: '/p/q/', objects: [] })).toThrow(
      'No objects found under s3://b/p/q'
    );
    expect(() =>
      buildS3SourceListing({
        bucket: 'b',
        prefix: 'p',
        objects: [
          { key: 'p/a', size: 1, lastModifiedMs: 0, etag: '' },
          { key: 'p/b', size: 1, lastModifiedMs: 0, etag: '' },
        ],
        maxObjects: 1,
      })
    ).toThrow(/too many objects/);
  });

  test('adapter listing pages through ListObjectsV2 and skips folder markers', async () => {
    const fake = new FakeS3();
    fake.put('data/src/', '');
    fake.put('data/src/a.txt', 'a');
    fake.put('data/src/empty-dir/', '');
    fake.put('data/src/n/b.txt', 'bb');
    fake.put('data/srcx/outside.txt', 'no');
    fake.put('other/c.txt', 'no');
    const adapter = createS3PathSourceAdapter({ client: fake, bucket: 'bkt', prefix: 'data/src/' });
    const listing = await adapter.list();
    expect(listing.entries.map((e) => e.relPath)).toEqual(['a.txt', 'n', 'n/b.txt']);
    expect(listing.objectCount).toBe(2);
  });
});

describe('incremental S3 source producer + member landing', () => {
  test('first run fetches everything, second fetches only the changed object; materialized tree equals S3', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const fake = new FakeS3();
    fake.put('data/src/a.txt', 'alpha'.repeat(300));
    fake.put('data/src/big.bin', bytes(900 * 1024, 3));
    fake.put('data/src/sub/empty.txt', '');
    fake.put('data/src/sub/deeper/note.txt', 'hello');
    fake.put('data/src/sub/skip.log', 'excluded');
    fake.put('data/src/x//odd name ü.txt', 'odd');

    const first = await runS3Incremental({ fake, store, catalogDir, excludePatterns: ['*.log'] });
    expect(first.commitWarning).toBeNull();
    expect(first.landed.log).toContain('5 files fetched');
    expect(first.landed.log).toContain('0 reused from catalog');
    expect(fake.getKeys.filter((k) => k.endsWith('.log'))).toEqual([]);
    const tree1 = await readTree(
      path.join(await materializeAndExtract(store, first.landed.manifestBytes, path.join(dir, 'o1')), 'src')
    );
    expect(tree1).toEqual(expectedTree(fake, 'data/src', (rel) => rel.endsWith('.log')));

    fake.getKeys = [];
    fake.put('data/src/sub/deeper/note.txt', 'hello, changed and longer', 1_700_000_500_000);
    const second = await runS3Incremental({ fake, store, catalogDir, excludePatterns: ['*.log'] });
    expect(second.commitWarning).toBeNull();
    expect(fake.getKeys).toEqual(['data/src/sub/deeper/note.txt']);
    expect(second.landed.log).toContain('1 files fetched');
    expect(second.landed.log).toContain('4 reused from catalog');
    const tree2 = await readTree(
      path.join(await materializeAndExtract(store, second.landed.manifestBytes, path.join(dir, 'o2')), 'src')
    );
    expect(tree2).toEqual(expectedTree(fake, 'data/src', (rel) => rel.endsWith('.log')));

    // Unchanged third run fetches nothing and yields the same manifest content.
    fake.getKeys = [];
    const third = await runS3Incremental({ fake, store, catalogDir, excludePatterns: ['*.log'] });
    expect(fake.getKeys).toEqual([]);
    expect(parseChunkManifest(third.landed.manifestBytes).contentSha256).toBe(
      parseChunkManifest(second.landed.manifestBytes).contentSha256
    );
    const catalog = await readDedupCatalog('cfg-s3', { catalogDir });
    expect(catalog.status).toBe('ok');
    if (catalog.status === 'ok') {
      expect(catalog.catalog.sourceKind).toBe('s3');
      expect(catalog.catalog.files['a.txt']!.ino).toBe(etagOf(Buffer.from('alpha'.repeat(300))).slice(1, -1));
    }
  });

  test('an object changed after listing (412) is backed up as fetched, warned and refetched next run', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const fake = new FakeS3();
    fake.put('data/src/a.txt', 'aaaa');
    fake.put('data/src/b.txt', 'bbbb');
    let changed = false;
    fake.beforeGet = (key) => {
      if (key === 'data/src/b.txt' && !changed) {
        changed = true;
        fake.put('data/src/b.txt', 'b changed after listing, longer', 1_700_000_900_000);
      }
    };
    const first = await runS3Incremental({ fake, store, catalogDir });
    expect(first.landed.log).toContain('b.txt changed while being read');
    expect(fake.getKeys.filter((k) => k.endsWith('b.txt')).length).toBe(2); // IfMatch → 412 → refetch
    const tree = await readTree(
      path.join(await materializeAndExtract(store, first.landed.manifestBytes, path.join(dir, 'o1')), 'src')
    );
    expect(tree).toEqual(expectedTree(fake, 'data/src'));
    const catalog = await readDedupCatalog('cfg-s3', { catalogDir });
    expect(catalog.status === 'ok' && Object.keys(catalog.catalog.files)).toEqual(['a.txt']);

    fake.getKeys = [];
    fake.beforeGet = null;
    const second = await runS3Incremental({ fake, store, catalogDir });
    expect(fake.getKeys).toEqual(['data/src/b.txt']);
    expect(second.landed.log).not.toContain('changed while being read');
  });

  test('an object deleted after listing (404) is omitted with a warning', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const fake = new FakeS3();
    fake.put('data/src/a.txt', 'aaaa');
    fake.put('data/src/gone.txt', 'soon gone');
    fake.put('data/src/z.txt', 'zzzz');
    fake.beforeGet = (key) => {
      if (key === 'data/src/gone.txt') fake.objects.delete(key);
    };
    const run = await runS3Incremental({ fake, store, catalogDir });
    expect(run.landed.log).toContain('gone.txt vanished before it could be read; skipped');
    const tree = await readTree(
      path.join(await materializeAndExtract(store, run.landed.manifestBytes, path.join(dir, 'o1')), 'src')
    );
    expect(tree).toEqual(expectedTree(fake, 'data/src'));
    expect(Object.keys(tree)).not.toContain('gone.txt');
  });

  test('a body shorter than Content-Length or another S3 error fails the run and commits no catalog', async () => {
    for (const mode of ['short', 'long', 'denied'] as const) {
      const dir = await tempDir();
      const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
      const catalogDir = path.join(dir, 'catalog');
      const fake = new FakeS3();
      fake.put('data/src/a.txt', 'aaaa');
      fake.put('data/src/b.bin', bytes(20_000, 1));
      if (mode === 'short') fake.bodyOverride = (key, body) => (key.endsWith('b.bin') ? body.subarray(0, 100) : body);
      if (mode === 'long') fake.bodyOverride = (key, body) => (key.endsWith('b.bin') ? Buffer.concat([body, Buffer.from('x')]) : body);
      if (mode === 'denied') fake.getError = (key) => (key.endsWith('b.bin') ? s3Error('AccessDenied', 403) : null);
      const expected = mode === 'short' ? /shorter than its Content-Length/ : mode === 'long' ? /longer than its Content-Length/ : /Cannot read s3:\/\/bkt\/data\/src\/b.bin: AccessDenied/;
      await expect(runS3Incremental({ fake, store, catalogDir })).rejects.toThrow(expected);
      expect((await readDedupCatalog('cfg-s3', { catalogDir })).status).toBe('missing');
    }
  });
});

describe('S3 source read-ahead', () => {
  test('keeps output order, bounds concurrency and buffered bytes, and streams large objects', async () => {
    const fake = new FakeS3();
    const expected: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const name = `f${String(i).padStart(3, '0')}`;
      // Every 10th object is large (not prefetched).
      fake.put(`p/${name}`, i % 10 === 5 ? bytes(300_000, i) : bytes(10_000 + i, i));
      expected.push(name);
    }
    fake.getDelay = (key) => (Number(key.slice(-3)) * 7919) % 13;
    let maxBuffered = 0;
    const readAhead = {
      maxInFlight: 4,
      maxBufferedBytes: 64 * 1024,
      smallObjectBytes: 100_000,
      maxAheadObjects: 16,
    };
    const adapter = createS3PathSourceAdapter({
      client: fake,
      bucket: 'bkt',
      prefix: 'p',
      readAhead,
      onBufferedBytes: (value) => {
        maxBuffered = Math.max(maxBuffered, value);
      },
    });
    const listing = await adapter.list();
    const order: string[] = [];
    for await (const item of adapter.fetch(listing.entries.map((e) => e.relPath))) {
      order.push(item.relPath);
      if (item.kind !== 'file') throw new Error('unexpected missing');
      const chunks: Buffer[] = [];
      for await (const chunk of item.data) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      expect(body.equals(fake.objects.get(`p/${item.relPath}`)!.body)).toBe(true);
      expect(item.entry.size).toBe(body.length);
    }
    expect(order).toEqual(expected);
    expect(fake.maxActiveGets).toBeGreaterThan(1);
    expect(fake.maxActiveGets).toBeLessThanOrEqual(readAhead.maxInFlight);
    expect(maxBuffered).toBeLessThanOrEqual(readAhead.maxBufferedBytes);
    expect(maxBuffered).toBeGreaterThan(0);
    expect(fake.getKeys.length).toBe(60);
  });

  test('abort cancels in-flight GetObject requests', async () => {
    const fake = new FakeS3();
    for (let i = 0; i < 10; i += 1) fake.put(`p/f${i}`, bytes(1000, i));
    fake.getDelay = (key) => (key.endsWith('f0') ? 0 : 5_000);
    const adapter = createS3PathSourceAdapter({ client: fake, bucket: 'bkt', prefix: 'p' });
    const listing = await adapter.list();
    const controller = new AbortController();
    const iterator = adapter
      .fetch(listing.entries.map((e) => e.relPath), { signal: controller.signal })
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort(new Error('cancelled'));
    const started = Date.now();
    await expect(iterator.next()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.abortedGets).toBeGreaterThan(0);
  });

  test('a run writes nothing to the temp directory', async () => {
    const dir = await tempDir();
    const isolatedTmp = path.join(dir, 'tmp');
    await fs.mkdir(isolatedTmp);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmp;
    try {
      const fake = new FakeS3();
      for (let i = 0; i < 20; i += 1) fake.put(`data/src/d${i % 3}/f${i}`, bytes(5000 + i, i));
      const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
      await runS3Incremental({ fake, store, catalogDir: path.join(dir, 'catalog') });
      expect(await fs.readdir(isolatedTmp)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });
});

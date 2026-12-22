import { afterEach, describe, expect, test } from 'bun:test';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import { landChunkedArtifact } from './land';
import { deriveS3ManifestLocation } from './location';
import { materializeChunkedArtifact } from './materialize';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  indexFileName,
  packFileName,
} from './pack-index';
import {
  MAX_STORED_CHUNK_BYTES,
  chunkManifestName,
  parseChunkManifest,
} from './manifest';
import { ChunkMissingError, isChunkMissingError } from './store';
import { createS3ChunkStore, readBoundedS3Body } from './store-s3';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-s3-'));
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

type StoredObject = { body: Buffer; lastModified: Date; contentLength?: number };

class FakeS3Client {
  readonly objects = new Map<string, StoredObject>();
  pageSize = 1000;
  rejectChecksums = false;
  headLengthOverride: number | null = null;
  checksumRejections = 0;
  checksumHeaderAttempts = 0;
  headCalls = 0;
  destroyCalls = 0;
  calls: string[] = [];
  getRanges: Array<string | undefined> = [];

  destroy(): void {
    this.destroyCalls += 1;
  }

  async send(command: any, _options?: { abortSignal?: AbortSignal }): Promise<any> {
    if (command instanceof PutObjectCommand) {
      this.calls.push('PutObject');
      const input = command.input;
      let body: Buffer;
      const rawBody = input.Body;
      if (Buffer.isBuffer(rawBody)) {
        body = Buffer.from(rawBody);
      } else if (rawBody instanceof Uint8Array) {
        body = Buffer.from(rawBody);
      } else if (rawBody && typeof rawBody[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = [];
        for await (const piece of rawBody as AsyncIterable<unknown>) {
          chunks.push(
            Buffer.isBuffer(piece)
              ? Buffer.from(piece)
              : Buffer.from(piece as Uint8Array)
          );
        }
        body = Buffer.concat(chunks);
      } else {
        throw new Error('Unsupported PutObject Body in fake S3 client');
      }
      if (input.ContentLength !== undefined && input.ContentLength !== body.length) {
        throw new Error('ContentLength mismatch');
      }
      if (input.ChecksumSHA256) {
        this.checksumHeaderAttempts += 1;
        if (this.rejectChecksums) {
          this.checksumRejections += 1;
          throw Object.assign(
            new Error('The x-amz-checksum-sha256 header is not supported by this provider'),
            { name: 'NotImplemented', $metadata: { httpStatusCode: 501 } }
          );
        }
        const expected = createHash('sha256').update(body).digest('base64');
        if (input.ChecksumSHA256 !== expected) {
          throw new Error('x-amz-checksum-sha256 mismatch');
        }
      }
      this.objects.set(input.Key, {
        body,
        lastModified: new Date(),
      });
      return {};
    }
    if (command instanceof GetObjectCommand) {
      this.calls.push('GetObject');
      const key = command.input.Key;
      this.getRanges.push(command.input.Range);
      const obj = this.objects.get(key);
      if (!obj) {
        throw Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        });
      }
      let bodyBytes = obj.body;
      let contentLength = obj.contentLength ?? obj.body.length;
      if (command.input.Range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range);
        if (!match) throw new Error(`Invalid Range header: ${command.input.Range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        bodyBytes = obj.body.subarray(start, Math.min(end + 1, obj.body.length));
        contentLength = bodyBytes.length;
      }
      const body = new Uint8Array(bodyBytes);
      return {
        ContentLength: contentLength,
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
      this.calls.push('ListObjectsV2');
      const input = command.input;
      const prefix: string = input.Prefix ?? '';
      const delimiter: string | undefined = input.Delimiter;
      const keys = [...this.objects.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort();
      const items: Array<{ kind: 'object' | 'prefix'; key: string }> = [];
      if (delimiter) {
        const seenPrefixes = new Set<string>();
        for (const key of keys) {
          const rest = key.slice(prefix.length);
          const index = rest.indexOf(delimiter);
          if (index >= 0) {
            const commonPrefix = prefix + rest.slice(0, index + delimiter.length);
            if (!seenPrefixes.has(commonPrefix)) {
              seenPrefixes.add(commonPrefix);
              items.push({ kind: 'prefix', key: commonPrefix });
            }
          } else {
            items.push({ kind: 'object', key });
          }
        }
      } else {
        for (const key of keys) items.push({ kind: 'object', key });
      }
      const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
      const page = items.slice(start, start + this.pageSize);
      const next = start + page.length;
      const truncated = next < items.length;
      return {
        Contents: page
          .filter((item) => item.kind === 'object')
          .map((item) => {
            const object = this.objects.get(item.key)!;
            return {
              Key: item.key,
              Size: object.body.length,
              LastModified: object.lastModified,
            };
          }),
        CommonPrefixes: page
          .filter((item) => item.kind === 'prefix')
          .map((item) => ({ Prefix: item.key })),
        IsTruncated: truncated,
        ...(truncated ? { NextContinuationToken: String(next) } : {}),
      };
    }
    if (command instanceof DeleteObjectsCommand) {
      this.calls.push('DeleteObjects');
      const keys = command.input.Delete?.Objects?.map((o: { Key?: string }) => o.Key) ?? [];
      for (const key of keys) {
        if (key) this.objects.delete(key);
      }
      return { Errors: [] };
    }
    if (command instanceof HeadObjectCommand) {
      this.calls.push('HeadObject');
      this.headCalls += 1;
      const obj = this.objects.get(command.input.Key);
      if (!obj) {
        throw Object.assign(new Error('NotFound'), {
          name: 'NotFound',
          $metadata: { httpStatusCode: 404 },
        });
      }
      return {
        ContentLength: this.headLengthOverride ?? obj.body.length,
      };
    }
    throw new Error(`Unexpected S3 command: ${command?.constructor?.name}`);
  }
}

const PROFILE = {
  endpoint: 'https://s3.example.test',
  region: 'us-east-1',
  bucket: 'mybucket',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  forcePathStyle: true,
};

function makeStore(fake: FakeS3Client, prefix = 'backups/job1') {
  let factoryCalls = 0;
  const store = createS3ChunkStore({
    profile: PROFILE,
    prefix,
    createClient: async () => {
      factoryCalls += 1;
      return fake as unknown as S3Client;
    },
  });
  return { store, factoryCalls: () => factoryCalls };
}

async function writePackFile(dir: string, name: string, bytes: Buffer): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, bytes, { mode: 0o600 });
  return filePath;
}

describe('S3ChunkStore with in-memory fake client', () => {
  test('put/list/read/delete packs and indexes, checksum fallback size check, pagination', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    fake.pageSize = 2;
    fake.rejectChecksums = true;
    const { store, factoryCalls } = makeStore(fake);
    expect(store.label).toBe('s3://mybucket/backups/job1');

    const bytesA = Buffer.from('pack-a-bytes');
    const bytesB = Buffer.from('pack-b-bytes-longer');
    const bytesC = Buffer.from('pack-c');
    const idA = sha256(bytesA);
    const idB = sha256(bytesB);
    const idC = sha256(bytesC);

    await store.putPack(idA, await writePackFile(dir, 'a.pack', bytesA));
    // First put was rejected for its checksum header and retried without it.
    expect(fake.checksumRejections).toBe(1);
    expect(fake.checksumHeaderAttempts).toBe(1);
    expect(
      fake.objects
        .get(`backups/job1/.lazybackup-chunks/packs/${packFileName(idA)}`)
        ?.body.equals(bytesA)
    ).toBe(true);

    await store.putPack(idB, await writePackFile(dir, 'b.pack', bytesB));
    await store.putPack(idC, await writePackFile(dir, 'c.pack', bytesC));
    // Decision remembered: no further checksum attempts; each checksum-less
    // upload is size-checked with HEAD.
    expect(fake.checksumHeaderAttempts).toBe(1);
    expect(fake.headCalls).toBe(3);

    const indexABytes = Buffer.from('{"index":"a"}');
    const indexBBytes = Buffer.from('{"index":"b"}');
    const nameA = indexFileName(idA, false);
    const nameB = indexFileName(idB, false);
    const nameC = indexFileName(idC, true);
    await store.putIndex(nameA, indexABytes);
    await store.putIndex(nameB, indexBBytes);
    await store.putIndex(nameC, Buffer.from('age-index'));

    const listedPacks = await store.listPacks();
    expect(listedPacks.map((p) => p.name).sort()).toEqual([idA, idB, idC].sort());
    for (const info of listedPacks) {
      expect(info.size).toBe(
        info.name === idA ? bytesA.length : info.name === idB ? bytesB.length : bytesC.length
      );
      expect(info.mtimeMs).toBeGreaterThan(0);
    }
    const listedIndexes = await store.listIndexes();
    expect(listedIndexes.map((i) => i.name).sort()).toEqual([nameA, nameB, nameC].sort());

    expect(Buffer.from(await store.readIndex(nameB)).equals(indexBBytes)).toBe(true);

    const ranges = await store.readPackRanges(idB, [
      { offset: 0, length: 4 },
      { offset: 5, length: 7 },
    ]);
    expect(Buffer.from(ranges[0]!).toString()).toBe('pack');
    expect(Buffer.from(ranges[1]!).toString()).toBe('b-bytes');
    expect(fake.getRanges.slice(-2)).toEqual([
      'bytes=0-3',
      'bytes=5-11',
    ]);
    expect(await store.readPackRanges(idB, [])).toEqual([]);

    await store.deleteIndexes([nameA, nameC]);
    expect([...fake.objects.keys()].some((key) => key.includes(nameA))).toBe(false);
    expect(fake.objects.has(`backups/job1/.lazybackup-chunks/index/${nameB}`)).toBe(true);
    await store.deletePacks([idA, idC]);
    expect([...fake.objects.keys()].some((key) => key.includes(idA))).toBe(false);
    expect(fake.objects.has(`backups/job1/.lazybackup-chunks/packs/${packFileName(idB)}`)).toBe(
      true
    );

    // Missing pack / index / manifest errors.
    const missingPack = await store
      .readPackRanges(idA, [{ offset: 0, length: 1 }])
      .catch((error: unknown) => error);
    expect(missingPack).toBeInstanceOf(ChunkMissingError);
    expect(isChunkMissingError(missingPack)).toBe(true);
    expect((missingPack as ChunkMissingError).kind).toBe('pack');
    expect((missingPack as Error).message).toContain(packFileName(idA));

    const missingIndex = await store
      .readIndex(nameA)
      .catch((error: unknown) => error);
    expect(missingIndex).toBeInstanceOf(ChunkMissingError);
    expect((missingIndex as ChunkMissingError).kind).toBe('index');
    expect((missingIndex as Error).message).toContain(nameA);

    const missingManifest = await store
      .readManifest('missing.chunks.json')
      .catch((error: unknown) => error);
    expect((missingManifest as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(factoryCalls()).toBe(1);
  });

  test('putPack overwrites an existing orphan pack with the same id', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    const { store } = makeStore(fake);
    const good = Buffer.from('good pack bytes');
    const packId = sha256(good);
    const key = `backups/job1/.lazybackup-chunks/packs/${packFileName(packId)}`;
    fake.objects.set(key, {
      body: Buffer.from('corrupt old pack'),
      lastModified: new Date(),
    });
    await store.putPack(packId, await writePackFile(dir, 'good.pack', good));
    expect(fake.objects.get(key)?.body.equals(good)).toBe(true);
    expect((await store.listPacks()).find((pack) => pack.name === packId)?.size).toBe(
      good.length
    );
  });

  test('name validation rejects unsafe names before touching the client', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    const { store, factoryCalls } = makeStore(fake, 'validate');
    const badPack = '../evil';
    await expect(store.putPack(badPack, path.join(dir, 'x'))).rejects.toThrow(
      /Invalid pack id/
    );
    await expect(store.putIndex('../evil.idx', Buffer.from('x'))).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(store.readIndex('../evil.idx')).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(
      store.readPackRanges('bad', [{ offset: 0, length: 1 }])
    ).rejects.toThrow(/Invalid pack id/);
    await expect(store.deletePacks(['bad'])).rejects.toThrow(/Invalid pack id/);
    await expect(store.deleteIndexes(['bad.idx'])).rejects.toThrow(
      /Invalid chunk index name/
    );
    expect(factoryCalls()).toBe(0);
  });

  test('manifests at base and depth-2, excluding the chunk store dir', async () => {
    const fake = new FakeS3Client();
    fake.pageSize = 1;
    const { store } = makeStore(fake, '/tenant/a/');
    expect(store.label).toBe('s3://mybucket/tenant/a');

    const baseManifest = Buffer.from('{"base":true}');
    const versionManifest = Buffer.from('{"version":true}');
    const depth2Manifest = Buffer.from('{"depth2":true}');
    await store.putManifest('a.gz.chunks.json', baseManifest);
    await store.putManifest('2026-12-16_03-00-00/a.gz.chunks.json', versionManifest);
    await store.putManifest('nested/inner/a.gz.chunks.json', depth2Manifest);
    await store.putManifest('.lazybackup-chunks/fake.chunks.json', Buffer.from('{}'));
    const packBytes = Buffer.from('x');
    const packId = sha256(packBytes);
    await store.putPack(packId, await writePackFile(await tempDir(), 'x.pack', packBytes));

    expect((await store.listManifests()).sort()).toEqual(
      ['2026-12-16_03-00-00/a.gz.chunks.json', 'a.gz.chunks.json'].sort()
    );
    expect(
      Buffer.from(await store.readManifest('2026-12-16_03-00-00/a.gz.chunks.json')).equals(
        versionManifest
      )
    ).toBe(true);
    expect(fake.objects.has('tenant/a/a.gz.chunks.json')).toBe(true);
    expect(fake.objects.has('tenant/a/2026-12-16_03-00-00/a.gz.chunks.json')).toBe(true);
  });

  test('reads reject oversized indexes/manifests, truncated ranges and oversized uploads', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    const { store } = makeStore(fake, 'caps');
    const packBytes = Buffer.from('short-pack');
    const packId = sha256(packBytes);
    await store.putPack(packId, await writePackFile(dir, 'short.pack', packBytes));

    await expect(
      store.readPackRanges(packId, [{ offset: 5, length: 20 }])
    ).rejects.toThrow(/integrity/i);
    await expect(
      store.readPackRanges(packId, [{ offset: 0, length: MAX_PACK_BYTES + 1 }])
    ).rejects.toThrow(/exceeds maximum/);
    await expect(
      store.readPackRanges(packId, [
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
      ])
    ).rejects.toThrow(/batch exceeds maximum/);

    const oversizedFile = await writePackFile(dir, 'big.pack', Buffer.from('x'));
    await fs.truncate(oversizedFile, MAX_PACK_BYTES + 1);
    await expect(store.putPack(sha256(Buffer.from('big')), oversizedFile)).rejects.toThrow(
      /exceeds maximum size/
    );

    // Bounded streaming read rejects even when ContentLength is absent.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_STORED_CHUNK_BYTES + 1));
        controller.close();
      },
    });
    await expect(
      readBoundedS3Body(
        { transformToWebStream: () => stream },
        MAX_STORED_CHUNK_BYTES,
        'Stored chunk'
      )
    ).rejects.toThrow(/exceeds maximum size/i);

    const indexName = indexFileName(packId, false);
    await store.putIndex(indexName, Buffer.from('{}'));
    const indexKey = `caps/.lazybackup-chunks/index/${indexName}`;
    const saved = fake.objects.get(indexKey)!;
    fake.objects.set(indexKey, { ...saved, contentLength: MAX_INDEX_BYTES + 1 });
    await expect(store.readIndex(indexName)).rejects.toThrow(/exceeds maximum size/i);

    fake.objects.set('caps/big.chunks.json', {
      body: Buffer.from('{}'),
      lastModified: new Date(),
      contentLength: MAX_INDEX_BYTES * 100 + 1,
    });
    await expect(store.readManifest('big.chunks.json')).rejects.toThrow(
      /exceeds maximum size/i
    );
  });

  test('sweepTemp removes old pack/index temps and keeps fresh or unrelated objects', async () => {
    const fake = new FakeS3Client();
    const { store } = makeStore(fake, 'sweep2');
    const prefix = 'sweep2/.lazybackup-chunks';
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const freshTime = new Date();
    fake.objects.set(`${prefix}/packs/.tmp-old-pack`, {
      body: Buffer.from('old'),
      lastModified: oldTime,
    });
    fake.objects.set(`${prefix}/packs/.tmp-fresh-pack`, {
      body: Buffer.from('fresh'),
      lastModified: freshTime,
    });
    fake.objects.set(`${prefix}/index/.tmp-old-index`, {
      body: Buffer.from('old'),
      lastModified: oldTime,
    });
    fake.objects.set(`${prefix}/index/.tmp-fresh-index`, {
      body: Buffer.from('fresh'),
      lastModified: freshTime,
    });
    fake.objects.set(`${prefix}/packs/not-hex.tmp`, {
      body: Buffer.from('keep'),
      lastModified: oldTime,
    });

    expect(await store.sweepTemp(60 * 60 * 1000)).toBe(2);
    expect(fake.objects.has(`${prefix}/packs/.tmp-old-pack`)).toBe(false);
    expect(fake.objects.has(`${prefix}/index/.tmp-old-index`)).toBe(false);
    expect(fake.objects.has(`${prefix}/packs/.tmp-fresh-pack`)).toBe(true);
    expect(fake.objects.has(`${prefix}/index/.tmp-fresh-index`)).toBe(true);
    expect(fake.objects.has(`${prefix}/packs/not-hex.tmp`)).toBe(true);
  });

  test('A3 land→materialize round-trip for base and version manifests via string derivation', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    const basePrefix = 'tenant/a';
    const baseStore = createS3ChunkStore({
      profile: PROFILE,
      prefix: basePrefix,
      createClient: async () => fake as unknown as S3Client,
    });
    const baseData = Buffer.from(
      Array.from({ length: 5000 }, (_, i) => `base line ${i} payload\n`).join('')
    );
    const baseInput = path.join(dir, 'db.sql.gz');
    await fs.writeFile(baseInput, gzipSync(baseData, { level: 6 }));
    const landedBase = await landChunkedArtifact({
      localFilePath: baseInput,
      archiveName: 'db.sql.gz',
      store: baseStore,
      manifestRelPath: chunkManifestName('db.sql.gz'),
      encryption: null,
    });
    const baseManifest = parseChunkManifest(landedBase.manifestBytes);
    const baseKey = `${basePrefix}/${chunkManifestName('db.sql.gz')}`;
    const baseLocation = deriveS3ManifestLocation(baseKey, baseManifest.store);
    expect(baseLocation).toEqual({
      base: basePrefix,
      manifestRelPath: 'db.sql.gz.chunks.json',
    });
    const baseReadStore = createS3ChunkStore({
      profile: PROFILE,
      prefix: baseLocation!.base,
      createClient: async () => fake as unknown as S3Client,
    });
    const baseOut = await materializeChunkedArtifact({
      store: baseReadStore,
      manifestRelPath: baseLocation!.manifestRelPath,
      expectedManifestSha256: landedBase.manifestSha256,
      manifestBytes: landedBase.manifestBytes,
      outputDir: path.join(dir, 'out-base'),
    });
    expect(gunzipSync(await fs.readFile(baseOut.localPath)).equals(baseData)).toBe(true);

    const version = '2026-12-16_03-00-00';
    const versionData = Buffer.concat([baseData, Buffer.from('tail change\n')]);
    const versionInput = path.join(dir, 'db-version.sql.gz');
    await fs.writeFile(versionInput, gzipSync(versionData, { level: 6 }));
    const versionRelPath = `${version}/${chunkManifestName('db.sql.gz')}`;
    const landedVersion = await landChunkedArtifact({
      localFilePath: versionInput,
      archiveName: 'db.sql.gz',
      store: baseStore,
      manifestRelPath: versionRelPath,
      encryption: null,
    });
    const versionManifest = parseChunkManifest(landedVersion.manifestBytes);
    expect(versionManifest.store).toBe('../.lazybackup-chunks');
    const versionLocation = deriveS3ManifestLocation(
      `${basePrefix}/${versionRelPath}`,
      versionManifest.store
    );
    expect(versionLocation).toEqual({
      base: basePrefix,
      manifestRelPath: versionRelPath,
    });
    const versionReadStore = createS3ChunkStore({
      profile: PROFILE,
      prefix: versionLocation!.base,
      createClient: async () => fake as unknown as S3Client,
    });
    const versionOut = await materializeChunkedArtifact({
      store: versionReadStore,
      manifestRelPath: versionLocation!.manifestRelPath,
      expectedManifestSha256: landedVersion.manifestSha256,
      manifestBytes: landedVersion.manifestBytes,
      outputDir: path.join(dir, 'out-version'),
    });
    expect(
      gunzipSync(await fs.readFile(versionOut.localPath)).equals(versionData)
    ).toBe(true);
  });

  test('B5 S3 store dispose destroys the cached client once', async () => {
    const fake = new FakeS3Client();
    const { store } = makeStore(fake, 'dispose');
    await store.putIndex(indexFileName('a'.repeat(64), false), Buffer.from('x'));
    expect(fake.destroyCalls).toBe(0);
    await store.dispose();
    expect(fake.destroyCalls).toBe(1);
    await store.dispose();
    expect(fake.destroyCalls).toBe(1);
  });

  test('checks upload size with HEAD even when the checksum header was accepted', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    const { store } = makeStore(fake, 'headcheck');
    const bytes = Buffer.from('head-check-pack');
    const id = sha256(bytes);
    const file = await writePackFile(dir, 'head.pack', bytes);
    await store.putPack(id, file);
    expect(fake.headCalls).toBe(1);

    fake.headLengthOverride = bytes.length - 1;
    const other = Buffer.from('another-pack-bytes');
    await expect(
      store.putPack(sha256(other), await writePackFile(dir, 'other.pack', other))
    ).rejects.toThrow(/S3 upload verification failed/);

    fake.headLengthOverride = null;
    await expect(
      store.putIndex(indexFileName(id, false), Buffer.from('{"index":true}'))
    ).resolves.toBeUndefined();
  });

  test('land + materialize round-trip through the fake S3 store', async () => {
    const dir = await tempDir();
    const fake = new FakeS3Client();
    fake.pageSize = 3;
    fake.rejectChecksums = true;
    const { store } = makeStore(fake, 'roundtrip');
    const data = Buffer.from(
      Array.from({ length: 20000 }, (_, i) => `line ${i} dedup s3 roundtrip payload\n`).join('')
    );
    const inputPath = path.join(dir, 'db.sql.gz');
    await fs.writeFile(inputPath, gzipSync(data, { level: 6 }));

    const landed = await landChunkedArtifact({
      localFilePath: inputPath,
      archiveName: 'db.sql.gz',
      store,
      manifestRelPath: chunkManifestName('db.sql.gz'),
      encryption: null,
    });
    const manifest = parseChunkManifest(landed.manifestBytes);
    expect(manifest.store).toBe('.lazybackup-chunks');
    expect(manifest.rawSize).toBe(data.length);
    expect(await store.listPacks().then((packs) => packs.length)).toBe(
      landed.stats.packsWritten
    );

    const outDir = path.join(dir, 'out');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'db.sql.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: outDir,
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(data)).toBe(true);
  });
});

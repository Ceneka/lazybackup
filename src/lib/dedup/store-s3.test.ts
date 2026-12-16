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
import { materializeChunkedArtifact } from './materialize';
import {
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  chunkManifestName,
  parseChunkManifest,
} from './manifest';
import { deriveS3ManifestLocation } from './location';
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

type StoredObject = { body: Buffer; lastModified: Date; contentLength?: number };

class FakeS3Client {
  readonly objects = new Map<string, StoredObject>();
  pageSize = 1000;
  rejectChecksums = false;
  checksumRejections = 0;
  checksumHeaderAttempts = 0;
  headCalls = 0;
  destroyCalls = 0;
  calls: string[] = [];

  destroy(): void {
    this.destroyCalls += 1;
  }

  async send(command: any, _options?: { abortSignal?: AbortSignal }): Promise<any> {
    if (command instanceof PutObjectCommand) {
      this.calls.push('PutObject');
      const input = command.input;
      const body = Buffer.isBuffer(input.Body)
        ? Buffer.from(input.Body)
        : Buffer.from(input.Body as Uint8Array);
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
      const obj = this.objects.get(key);
      if (!obj) {
        throw Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        });
      }
      const body = new Uint8Array(obj.body);
      return {
        ContentLength: obj.contentLength ?? body.byteLength,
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
      this.headCalls += 1;
      throw new Error('HEAD requests are not expected for chunk uploads');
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

describe('S3ChunkStore with in-memory fake client', () => {
  test('put/list/get/delete, no HEAD, paginated listing and remembered checksum fallback', async () => {
    const fake = new FakeS3Client();
    fake.pageSize = 2;
    fake.rejectChecksums = true;
    const { store, factoryCalls } = makeStore(fake);
    expect(store.label).toBe('s3://mybucket/backups/job1');

    const chunkA = Buffer.from('chunk-a');
    const chunkB = Buffer.from('chunk-b');
    const chunkC = Buffer.from('chunk-c');
    const nameA = `aa/${'a'.repeat(64)}.gz`;
    const nameB = `bb/${'b'.repeat(64)}.gz`;
    const nameC = `cc/${'c'.repeat(64)}.gz`;

    await store.putChunk(nameA, chunkA);
    // First put was rejected for its checksum header and retried without it.
    expect(fake.checksumRejections).toBe(1);
    expect(fake.checksumHeaderAttempts).toBe(1);
    expect(fake.objects.get(`backups/job1/.lazybackup-chunks/${nameA}`)?.body.equals(chunkA)).toBe(
      true
    );

    await store.putChunk(nameB, chunkB);
    await store.putChunk(nameC, chunkC);
    // Decision remembered: no further checksum attempts.
    expect(fake.checksumHeaderAttempts).toBe(1);
    expect(fake.headCalls).toBe(0);

    const listed = await store.listChunks();
    expect([...listed.keys()].sort()).toEqual([nameA, nameB, nameC].sort());
    for (const [name, info] of listed) {
      const expectedSize = name === nameA ? chunkA.length : name === nameB ? chunkB.length : chunkC.length;
      expect(info.size).toBe(expectedSize);
      expect(info.mtimeMs).toBeGreaterThan(0);
    }

    expect(Buffer.from(await store.readChunk(nameB)).equals(chunkB)).toBe(true);

    await store.deleteChunks([nameA, nameC]);
    expect([...fake.objects.keys()].some((key) => key.includes(nameA))).toBe(false);
    expect([...fake.objects.keys()].some((key) => key.includes(nameC))).toBe(false);
    expect(fake.objects.has(`backups/job1/.lazybackup-chunks/${nameB}`)).toBe(true);

    // Missing chunk / manifest errors.
    const missing = await store.readChunk(nameA).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ChunkMissingError);
    expect(isChunkMissingError(missing)).toBe(true);
    const missingManifest = await store
      .readManifest('missing.chunks.json')
      .catch((error: unknown) => error);
    expect((missingManifest as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(factoryCalls()).toBe(1);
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
    await store.putChunk(`aa/${'a'.repeat(64)}.gz`, Buffer.from('x'));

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

  test('A1 S3 store rejects stored chunks/manifests above the byte caps', async () => {
    const fake = new FakeS3Client();
    const { store } = makeStore(fake, 'caps');
    const chunkName = `aa/${'a'.repeat(64)}.gz`;
    await store.putChunk(chunkName, Buffer.alloc(MAX_STORED_CHUNK_BYTES + 1, 1));
    await expect(store.readChunk(chunkName)).rejects.toThrow(/too large|exceeds/i);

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

    fake.objects.set('caps/big.chunks.json', {
      body: Buffer.from('{}'),
      lastModified: new Date(),
      contentLength: MAX_MANIFEST_BYTES + 1,
    });
    await expect(store.readManifest('big.chunks.json')).rejects.toThrow(
      /exceeds maximum size/i
    );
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
    await store.putChunk(`aa/${'a'.repeat(64)}.gz`, Buffer.from('x'));
    expect(fake.destroyCalls).toBe(0);
    await store.dispose();
    expect(fake.destroyCalls).toBe(1);
    await store.dispose();
    expect(fake.destroyCalls).toBe(1);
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

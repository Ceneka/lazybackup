import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Readable } from 'stream';
import { gzipSync, gunzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { deriveChunkKey } from './chunk-id';
import { landChunkedArtifact, type LandChunkedArtifactEncryption } from './land';
import { materializeChunkedArtifact, planChunkedArtifact } from './materialize';
import { CHUNK_STORE_DIR, chunkManifestName, parseChunkManifest } from './manifest';
import { createLocalChunkStore, type ChunkStore } from './store';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-mat-stream-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** Pseudo-random, partly compressible data (deterministic). */
function makeData(size: number, seed = 0x9e3779b9): Buffer {
  let state = seed >>> 0;
  const out = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = (i >> 9) % 3 === 0 ? 0x41 + (i % 7) : state & 0xff;
  }
  return out;
}

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

type Fixture = {
  dir: string;
  baseDir: string;
  store: ChunkStore;
  manifestRelPath: string;
  identities?: string[];
};

async function landFixture(options: {
  chunker: 'fastcdc' | 'member';
  encrypted: boolean;
  size?: number;
}): Promise<Fixture> {
  const dir = await tempDir();
  const baseDir = path.join(dir, 'dest');
  const store = createLocalChunkStore({ baseDir });
  const archiveName = 'db.sql.gz';
  const manifestRelPath = chunkManifestName(archiveName);
  let encryption: LandChunkedArtifactEncryption | null = null;
  let identities: string[] | undefined;
  if (options.encrypted) {
    const { identity, recipient } = await generateAgeKeyPair();
    encryption = { recipients: [recipient], chunkKey: deriveChunkKey(identity, 'cfg', [recipient]) };
    identities = [identity];
  }
  const data = makeData(options.size ?? 2 * 1024 * 1024);
  if (options.chunker === 'fastcdc') {
    const input = path.join(dir, archiveName);
    await fs.writeFile(input, gzipSync(data));
    await landChunkedArtifact({
      localFilePath: input,
      archiveName,
      store,
      manifestRelPath,
      encryption,
      identities,
      packTargetBytes: 128 * 1024,
    });
  } else {
    const parts = [data.subarray(0, data.length / 2), data.subarray(data.length / 2)];
    await landChunkedArtifact({
      input: {
        kind: 'members',
        produce: async function* () {
          for (const part of parts) {
            yield {
              kind: 'bytes' as const,
              data: (async function* () {
                yield part;
              })(),
            };
          }
        },
      },
      archiveName,
      store,
      manifestRelPath,
      encryption,
      identities,
      packTargetBytes: 128 * 1024,
    });
  }
  return { dir, baseDir, store, manifestRelPath, identities };
}

/** Store proxy counting readPackRanges calls (started / settled). */
function countingStore(store: ChunkStore, delayMs = 0) {
  const counters = { started: 0, settled: 0, aborted: 0 };
  const proxy = new Proxy(store, {
    get(target, prop) {
      if (prop === 'readPackRanges') {
        return async (packId: string, ranges: { offset: number; length: number }[], signal?: AbortSignal) => {
          counters.started += 1;
          try {
            if (delayMs) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, delayMs);
                signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    counters.aborted += 1;
                    reject(signal.reason);
                  },
                  { once: true }
                );
              });
            }
            return await target.readPackRanges(packId, ranges, signal);
          } finally {
            counters.settled += 1;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ChunkStore;
  return { store: proxy, counters };
}

describe('planChunkedArtifact + open', () => {
  for (const chunker of ['fastcdc', 'member'] as const) {
    for (const encrypted of [false, true]) {
      test(`stream bytes equal file bytes (${chunker}, ${encrypted ? 'age' : 'plain'})`, async () => {
        const fx = await landFixture({ chunker, encrypted });
        const plan = await planChunkedArtifact({
          store: fx.store,
          manifestRelPath: fx.manifestRelPath,
          identities: fx.identities,
        });
        const first = await collect(plan.open());
        // Repeatable: a second pass gives the same bytes without re-planning.
        const second = await collect(plan.open());
        const file = await materializeChunkedArtifact({
          store: fx.store,
          manifestRelPath: fx.manifestRelPath,
          identities: fx.identities,
          outputDir: path.join(fx.dir, 'out'),
        });
        const fileBytes = await fs.readFile(file.localPath);
        expect(first.equals(fileBytes)).toBe(true);
        expect(second.equals(fileBytes)).toBe(true);
        expect(gunzipSync(first).length).toBe(plan.rawSize);
        expect(plan.encrypted).toBe(encrypted);
        if (encrypted) {
          expect(plan.emittedBytes).toBeNull();
        } else {
          expect(plan.emittedBytes).toBe(first.length);
          expect(plan.storedBytes).toBe(first.length);
        }
        const manifest = parseChunkManifest(
          await fs.readFile(path.join(fx.baseDir, fx.manifestRelPath))
        );
        expect(manifest.chunker.algorithm).toBe(
          chunker === 'fastcdc' ? 'fastcdc-gear32-v1' : 'tar-member-fastcdc-v1'
        );
      });
    }
  }

  test('a corrupt chunk mid-stream errors the stream with the integrity message', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false, size: 3 * 1024 * 1024 });
    const plan = await planChunkedArtifact({ store: fx.store, manifestRelPath: fx.manifestRelPath });
    // Corrupt the pack holding a chunk in the middle of the manifest.
    const chunkIds = parseChunkManifest(
      await fx.store.readManifest(fx.manifestRelPath)
    ).chunks;
    expect(plan.manifest.chunkCount).toBe(chunkIds.length);
    const middleId = chunkIds[Math.floor(chunkIds.length / 2)]!;
    const packsDir = path.join(fx.baseDir, CHUNK_STORE_DIR, 'packs');
    let corrupted = false;
    for (const name of await fs.readdir(packsDir)) {
      const packPath = path.join(packsDir, name);
      const indexName = `${name.replace(/\.pack$/, '')}.idx`;
      const index = JSON.parse(
        await fs.readFile(path.join(fx.baseDir, CHUNK_STORE_DIR, 'index', indexName), 'utf8')
      ) as { chunks: [string, number, number][] };
      const entry = index.chunks.find(([id]) => id === middleId);
      if (!entry) continue;
      const bytes = await fs.readFile(packPath);
      bytes[entry[1] + Math.floor(entry[2] / 2)] ^= 0xff;
      await fs.writeFile(packPath, bytes);
      corrupted = true;
    }
    expect(corrupted).toBe(true);
    const stream = plan.open();
    let received = 0;
    const error = await (async () => {
      try {
        for await (const chunk of stream) received += (chunk as Buffer).length;
        return null;
      } catch (err) {
        return err as Error;
      }
    })();
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toMatch(/Chunk integrity check failed/);
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(plan.storedBytes);
  });

  test('the last chunk is held back until the final checks pass', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false });
    const plan = await planChunkedArtifact({ store: fx.store, manifestRelPath: fx.manifestRelPath });
    // Tamper with the plan's expected content hash through a forged manifest
    // copy: every chunk verifies but the final content check fails.
    const manifestPath = path.join(fx.baseDir, fx.manifestRelPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.contentSha256 = '0'.repeat(64);
    const forged = Buffer.from(JSON.stringify(manifest));
    const forgedPlan = await planChunkedArtifact({
      store: fx.store,
      manifestRelPath: fx.manifestRelPath,
      manifestBytes: forged,
    });
    let received = Buffer.alloc(0);
    const error = await (async () => {
      try {
        for await (const chunk of forgedPlan.open()) {
          received = Buffer.concat([received, chunk as Buffer]);
        }
        return null;
      } catch (err) {
        return err as Error;
      }
    })();
    expect(error?.message).toMatch(/content sha256 mismatch/);
    const full = await collect(plan.open());
    expect(received.length).toBeLessThan(full.length);
    // What was delivered decompresses to strictly less than rawSize.
    expect(gunzipSync(received).length).toBeLessThan(plan.rawSize);
  });

  test('a missing chunk fails at plan time before any byte or pack read', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false });
    const packsDir = path.join(fx.baseDir, CHUNK_STORE_DIR, 'packs');
    const [firstPack] = (await fs.readdir(packsDir)).sort();
    await fs.rm(path.join(packsDir, firstPack!));
    const { store, counters } = countingStore(fx.store);
    const error = await planChunkedArtifact({ store, manifestRelPath: fx.manifestRelPath }).catch(
      (err: unknown) => err as Error
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/is missing from/);
    expect(counters.started).toBe(0);
  });

  test('abort destroys the stream and stops the range reads', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false, size: 3 * 1024 * 1024 });
    const { store, counters } = countingStore(fx.store, 30);
    const plan = await planChunkedArtifact({ store, manifestRelPath: fx.manifestRelPath, concurrency: 2 });
    const controller = new AbortController();
    const stream = plan.open({ signal: controller.signal });
    const error = await new Promise<Error>((resolve) => {
      stream.once('data', () => {
        controller.abort(new Error('restore cancelled'));
      });
      stream.once('error', resolve);
    });
    expect(error.message).toBe('restore cancelled');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(counters.started).toBeLessThan(plan.manifest.chunkCount);
    expect(counters.settled).toBe(counters.started);
  });

  test('destroying the stream releases its prefetches', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false, size: 3 * 1024 * 1024 });
    const { store, counters } = countingStore(fx.store, 50);
    const plan = await planChunkedArtifact({ store, manifestRelPath: fx.manifestRelPath, concurrency: 3 });
    const stream = plan.open();
    stream.resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(counters.aborted).toBeGreaterThan(0);
    expect(counters.settled).toBe(counters.started);
  });

  test('prefetch stays bounded while the consumer is paused', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false, size: 4 * 1024 * 1024 });
    const { store, counters } = countingStore(fx.store);
    const concurrency = 2;
    const plan = await planChunkedArtifact({ store, manifestRelPath: fx.manifestRelPath, concurrency });
    const stream = plan.open();
    await new Promise<void>((resolve) => {
      stream.once('data', () => {
        stream.pause();
        resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const totalRanges = plan.manifest.chunkCount; // ≥ ranges (one chunk per small pack or more)
    expect(totalRanges).toBeGreaterThan(concurrency + 4);
    // Blocked on the first pushes: only the current ranges + `concurrency` ahead.
    expect(counters.started).toBeLessThanOrEqual(concurrency + 3);
    stream.destroy();
  });
});

describe('materializeChunkedArtifact on top of the plan', () => {
  test('removes the partial file when the stream fails', async () => {
    const fx = await landFixture({ chunker: 'fastcdc', encrypted: false });
    const packsDir = path.join(fx.baseDir, CHUNK_STORE_DIR, 'packs');
    const names = (await fs.readdir(packsDir)).sort();
    const last = path.join(packsDir, names[names.length - 1]!);
    const bytes = await fs.readFile(last);
    bytes[bytes.length - 2] ^= 0xff;
    await fs.writeFile(last, bytes);
    const outDir = path.join(fx.dir, 'out');
    const error = await materializeChunkedArtifact({
      store: fx.store,
      manifestRelPath: fx.manifestRelPath,
      outputDir: outDir,
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    await expect(fs.stat(path.join(outDir, 'db.sql.gz'))).rejects.toThrow();
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import { gzipSync, gunzipSync } from 'zlib';
import { landChunkedArtifact } from './land';
import { materializeChunkedArtifact } from './materialize';
import { chunkManifestName, parseChunkManifest } from './manifest';
import { createLocalChunkStore } from './store';

const tempDirs: string[] = [];

async function tempDir(prefix = 'lazybackup-land-stream-test-'): Promise<string> {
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

/** Mix of repeated text and random blocks so chunks partly dedup. */
function makeData(size: number): Buffer {
  const parts: Buffer[] = [];
  let total = 0;
  const line = Buffer.from('lazybackup streamed dedup landing payload 0123456789\n');
  while (total < size) {
    const block =
      parts.length % 2 === 0 ? randomBytes(48 * 1024) : Buffer.alloc(32 * 1024, line);
    parts.push(block);
    total += block.length;
  }
  return Buffer.concat(parts).subarray(0, size);
}

/** Readable that yields `bytes` in small slices (like a producer's stdout). */
function sliced(bytes: Buffer, slice = 64 * 1024): Readable {
  let offset = 0;
  return new Readable({
    read() {
      if (offset >= bytes.length) {
        this.push(null);
        return;
      }
      const end = Math.min(offset + slice, bytes.length);
      this.push(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

async function exists(filePath: string): Promise<boolean> {
  return fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);
}

describe('landChunkedArtifact stream input', () => {
  test('lands the same chunks/manifest as file mode and materializes back', async () => {
    const data = makeData(3 * 1024 * 1024);
    const gz = gzipSync(data, { level: 6 });
    const archiveName = 'db.sql.gz';
    const manifestRelPath = chunkManifestName(archiveName);

    const fileBase = await tempDir();
    const gzPath = path.join(await tempDir(), archiveName);
    await fs.writeFile(gzPath, gz);
    const fromFile = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName,
      store: createLocalChunkStore({ baseDir: fileBase }),
      manifestRelPath,
      encryption: null,
      packTargetBytes: 512 * 1024,
    });

    const streamBase = await tempDir();
    let opened = 0;
    const streamStore = createLocalChunkStore({ baseDir: streamBase });
    const fromStream = await landChunkedArtifact({
      archiveName,
      store: streamStore,
      manifestRelPath,
      encryption: null,
      packTargetBytes: 512 * 1024,
      input: {
        kind: 'stream',
        open: () => {
          opened += 1;
          return sliced(gz);
        },
      },
    });
    expect(opened).toBe(1);

    const fileManifest = parseChunkManifest(fromFile.manifestBytes);
    const streamManifest = parseChunkManifest(fromStream.manifestBytes);
    expect(streamManifest.chunks).toEqual(fileManifest.chunks);
    expect(streamManifest.packs.length).toBeGreaterThan(0);
    expect(streamManifest.chunker).toEqual(fileManifest.chunker);
    expect((streamManifest as { contentSha256?: string }).contentSha256).toBe(sha256(data));
    expect(fromStream.stats.rawBytes).toBe(data.length);
    expect(fromStream.stats.chunks).toBe(fromFile.stats.chunks);

    const outDir = await tempDir();
    const materialized = await materializeChunkedArtifact({
      store: streamStore,
      manifestRelPath,
      expectedManifestSha256: fromStream.manifestSha256,
      outputDir: outDir,
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(data)).toBe(true);
  });

  test('a stream that errors at the very end throws and writes no manifest', async () => {
    const data = makeData(2 * 1024 * 1024);
    const gz = gzipSync(data);
    const base = await tempDir();
    const archiveName = 'vol.tar.gz';
    const manifestRelPath = chunkManifestName(archiveName);
    const failing = new PassThrough();
    const promise = landChunkedArtifact({
      archiveName,
      store: createLocalChunkStore({ baseDir: base }),
      manifestRelPath,
      encryption: null,
      packTargetBytes: 256 * 1024,
      input: {
        kind: 'stream',
        open: () => {
          // Every byte arrives, then the producer reports failure instead of EOF.
          void (async () => {
            for (let offset = 0; offset < gz.length; offset += 32 * 1024) {
              if (!failing.write(gz.subarray(offset, offset + 32 * 1024))) {
                await new Promise((resolve) => failing.once('drain', resolve));
              }
            }
            setTimeout(() => failing.destroy(new Error('pg_dump exited with code 1')), 20);
          })();
          return failing;
        },
      },
    });
    await expect(promise).rejects.toThrow('pg_dump exited with code 1');
    expect(await exists(path.join(base, manifestRelPath))).toBe(false);
  });

  test('abort stops a stream that never ends, without a manifest', async () => {
    const base = await tempDir();
    const archiveName = 'db.sql.gz';
    const manifestRelPath = chunkManifestName(archiveName);
    const controller = new AbortController();
    const hanging = new PassThrough();
    let producerSignal: AbortSignal | null = null;
    const promise = landChunkedArtifact({
      archiveName,
      store: createLocalChunkStore({ baseDir: base }),
      manifestRelPath,
      encryption: null,
      signal: controller.signal,
      input: {
        kind: 'stream',
        open: ({ signal }) => {
          producerSignal = signal;
          hanging.write(gzipSync(makeData(256 * 1024)).subarray(0, 4096));
          setTimeout(() => controller.abort(new Error('Cancelled by user')), 30);
          return hanging;
        },
      },
    });
    await expect(promise).rejects.toThrow('Cancelled by user');
    expect(producerSignal!.aborted).toBe(true);
    expect(await exists(path.join(base, manifestRelPath))).toBe(false);
  });

  test('a stream without gzip magic fails like file mode', async () => {
    const base = await tempDir();
    const archiveName = 'db.sql.gz';
    await expect(
      landChunkedArtifact({
        archiveName,
        store: createLocalChunkStore({ baseDir: base }),
        manifestRelPath: chunkManifestName(archiveName),
        encryption: null,
        input: { kind: 'stream', open: () => sliced(Buffer.from('ERROR: not gzip\n')) },
      })
    ).rejects.toThrow('missing 1f 8b magic');

    await expect(
      landChunkedArtifact({
        archiveName,
        store: createLocalChunkStore({ baseDir: base }),
        manifestRelPath: chunkManifestName(archiveName),
        encryption: null,
        input: { kind: 'stream', open: () => sliced(Buffer.alloc(0)) },
      })
    ).rejects.toThrow('missing 1f 8b magic');
    expect(await exists(path.join(base, chunkManifestName(archiveName)))).toBe(false);
  });
});

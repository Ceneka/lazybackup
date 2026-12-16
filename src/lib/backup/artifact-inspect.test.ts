import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable, Transform, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { pack as tarPack } from 'tar-stream';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { encryptLocalFile } from '@/lib/crypto/files';
import {
  createArtifactInspector,
  inspectArtifactFile,
} from './artifact-inspect';
import { verifyArchiveSelfTest } from './verify-artifact';
import { prepareDirectLocalArtifact } from './land-file';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-artifact-inspect-'));

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

let counter = 0;
async function tempPath(name: string): Promise<string> {
  return path.join(tmp, `${counter++}-${name}`);
}

async function hashFile(filePath: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
}

async function gzipBytes(bytes: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const gzip = createGzip();
  gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    gzip.on('end', resolve);
    gzip.on('error', reject);
  });
  gzip.end(bytes);
  await done;
  return Buffer.concat(chunks);
}

async function makeTar(entries: Array<{ name: string; body: Buffer }>): Promise<Buffer> {
  const pack = tarPack();
  const chunks: Buffer[] = [];
  pack.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    pack.on('end', resolve);
    pack.on('error', reject);
  });
  for (const entry of entries) {
    pack.entry({ name: entry.name, size: entry.body.length }, entry.body);
  }
  pack.finalize();
  await done;
  return Buffer.concat(chunks);
}

/** Stream bytes through an inspector into `destinationPath`. */
async function streamThroughInspector(
  chunks: AsyncIterable<Buffer> | Iterable<Buffer>,
  archiveName: string,
  destinationPath: string
) {
  const inspector = createArtifactInspector(archiveName);
  await pipeline(Readable.from(chunks), inspector, createWriteStream(destinationPath));
  return inspector;
}

describe('createArtifactInspector', () => {
  test('hashes + self-tests a complete gzip stream on the written bytes', async () => {
    const file = await tempPath('dump.sql.gz');
    const gzip = await gzipBytes(Buffer.from('hello database dump\n'.repeat(1000)));
    const inspector = await streamThroughInspector([gzip], 'dump.sql.gz', file);
    const result = await inspector.result();

    expect(result.sha256).toBe(await hashFile(file));
    expect(result.bytes).toBe(gzip.length);
    expect(result.selfTest).toEqual({ kind: 'gzip', bytes: gzip.length, members: null });
  });

  test('counts tar members and hashes a complete tar.gz', async () => {
    const file = await tempPath('volume.tar.gz');
    const tar = await makeTar([
      { name: 'a.txt', body: Buffer.from('hello') },
      { name: 'dir/b.txt', body: Buffer.from('world') },
    ]);
    const gzip = await gzipBytes(tar);
    const inspector = await streamThroughInspector([gzip], 'volume.tar.gz', file);
    const result = await inspector.result();

    expect(result.sha256).toBe(await hashFile(file));
    expect(result.selfTest).toEqual({
      kind: 'tar.gz',
      bytes: gzip.length,
      members: 2,
    });
  });

  test('unknown/encrypted names only hash', async () => {
    const file = await tempPath('volume.tar.gz.age');
    const bytes = Buffer.from('ciphertext');
    const inspector = await streamThroughInspector([bytes], 'volume.tar.gz.age', file);
    const result = await inspector.result();

    expect(result.sha256).toBe(await hashFile(file));
    expect(result.bytes).toBe(bytes.length);
    expect(result.selfTest).toBeNull();
  });

  test('failing self-test does not break the producer pipeline and keeps hashing', async () => {
    const file = await tempPath('bad.sql.gz');
    const bytes = Buffer.from('definitely not gzip');
    const inspector = await streamThroughInspector([bytes], 'bad.sql.gz', file);

    await expect(inspector.result()).rejects.toThrow(
      'Archive self-test failed: incorrect header check'
    );
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(await hashFile(file)).toBe(
      createHash('sha256').update(bytes).digest('hex')
    );
  });

  test('rejects truncated tar.gz with the same message as verifyArchiveSelfTest', async () => {
    const tar = await makeTar([{ name: 'big.bin', body: Buffer.alloc(4096, 7) }]);
    const truncated = await gzipBytes(tar.subarray(0, 512 + 100));
    const verifyFile = await tempPath('truncated-verify.tar.gz');
    await fs.writeFile(verifyFile, truncated);
    const verifyError = await verifyArchiveSelfTest(verifyFile, 'truncated.tar.gz').catch(
      (error: unknown) => error as Error
    );

    const streamFile = await tempPath('truncated-stream.tar.gz');
    const inspector = await streamThroughInspector([truncated], 'truncated.tar.gz', streamFile);
    const streamError = await inspector.result().catch((error: unknown) => error as Error);

    expect(verifyError.message).toBe('Archive self-test failed: Unexpected end of data');
    expect(streamError.message).toBe(verifyError.message);
    // Every byte still reached the file and was hashed.
    expect(await hashFile(streamFile)).toBe(await hashFile(verifyFile));
  });

  test('rejects a truncated gzip member', async () => {
    const gzip = await gzipBytes(Buffer.from('x'.repeat(10_000)));
    const truncated = gzip.subarray(0, gzip.length - 12);
    const verifyFile = await tempPath('truncated-verify.sql.gz');
    await fs.writeFile(verifyFile, truncated);
    const verifyError = await verifyArchiveSelfTest(verifyFile, 'truncated.sql.gz').catch(
      (error: unknown) => error as Error
    );
    const streamFile = await tempPath('truncated-stream.sql.gz');
    const inspector = await streamThroughInspector([truncated], 'truncated.sql.gz', streamFile);
    const streamError = await inspector.result().catch((error: unknown) => error as Error);

    expect(streamError.message).toBe(verifyError.message);
    expect(streamError.message).toMatch(/^Archive self-test failed: /);
  });

  test('streams a large generated gzip without buffering and hashes it', async () => {
    const blockSize = 64 * 1024;
    const totalInput = 50 * 1024 * 1024;
    const block = Buffer.alloc(blockSize);
    for (let i = 0; i < blockSize; i += 1) block[i] = (i * 31 + 7) % 251;
    const source = Readable.from(
      (async function* () {
        for (let sent = 0; sent < totalInput; sent += blockSize) {
          yield block;
        }
      })()
    );
    const gzip = createGzip({ level: 1 });
    const expectedHash = createHash('sha256');
    let expectedBytes = 0;
    const tee = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        expectedHash.update(chunk);
        expectedBytes += chunk.length;
        callback(null, chunk);
      },
    });
    const inspector = createArtifactInspector('large.sql.gz');
    const discard = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    await pipeline(source, gzip, tee, inspector, discard);
    const result = await inspector.result();

    expect(result.sha256).toBe(expectedHash.digest('hex'));
    expect(result.bytes).toBe(expectedBytes);
    expect(result.selfTest?.kind).toBe('gzip');
    expect(result.selfTest?.bytes).toBe(expectedBytes);
  }, 120_000);

  test('inspectArtifactFile returns hash and self-test in one read', async () => {
    const file = await tempPath('inspect.tar.gz');
    const tar = await makeTar([{ name: 'one.txt', body: Buffer.from('1') }]);
    const gzip = await gzipBytes(tar);
    await fs.writeFile(file, gzip);
    const inspection = await inspectArtifactFile(file, 'inspect.tar.gz');
    expect(inspection.sha256).toBe(await hashFile(file));
    expect(inspection.bytes).toBe(gzip.length);
    expect(inspection.selfTest).toEqual({
      kind: 'tar.gz',
      bytes: gzip.length,
      members: 1,
    });
  });
});

describe('inspection protects direct local landing', () => {
  test('a corrupt gzip stream never reaches the final name; only the partial is written/removed', async () => {
    const dir = await fs.mkdtemp(path.join(tmp, 'direct-'));
    const landing = await prepareDirectLocalArtifact({
      localDestination: dir,
      archiveName: 'bad.sql.gz',
    });
    const gzip = await gzipBytes(Buffer.from('x'.repeat(10_000)));
    const corrupt = gzip.subarray(0, gzip.length - 12);
    const inspector = createArtifactInspector('bad.sql.gz');
    await pipeline(
      Readable.from([corrupt]),
      inspector,
      createWriteStream(landing.outputPath)
    );

    let failed = false;
    try {
      await inspector.result();
      await landing.commit({ sha256: '0'.repeat(64) });
    } catch (error) {
      failed = true;
      expect((error as Error).message).toMatch(/^Archive self-test failed: /);
      await landing.discard();
    }
    expect(failed).toBe(true);
    // No final archive and no leftover partial file.
    expect(await fs.readdir(dir)).toEqual([]);
  });

  test('a valid stream commits with the inspector hash', async () => {
    const dir = await fs.mkdtemp(path.join(tmp, 'direct-ok-'));
    const landing = await prepareDirectLocalArtifact({
      localDestination: dir,
      archiveName: 'ok.sql.gz',
    });
    const gzip = await gzipBytes(Buffer.from('ok'));
    const inspector = createArtifactInspector('ok.sql.gz');
    await pipeline(
      Readable.from([gzip]),
      inspector,
      createWriteStream(landing.outputPath)
    );
    const inspection = await inspector.result();
    const landed = await landing.commit({ sha256: inspection.sha256 });
    expect(landed.artifactSha256).toBe(inspection.sha256);
    expect(landed.artifactPath).toBe(path.join(dir, 'ok.sql.gz'));
    expect(await fs.readdir(dir)).toEqual(['ok.sql.gz']);
  });
});

describe('encrypted artifact hashes', () => {
  test('encryptLocalFile returns the SHA-256 of the written ciphertext', async () => {
    const { recipient } = await generateAgeKeyPair();
    const plain = await tempPath('plain.bin');
    const out = await tempPath('plain.bin.age');
    await fs.writeFile(plain, Buffer.from('secret-bro-data'));
    const result = await encryptLocalFile(plain, recipient, out);
    expect(result.sha256).toBe(await hashFile(out));
    expect(result.bytesOut).toBe((await fs.stat(out)).size);
  });
});

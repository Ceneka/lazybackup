import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { durable } from './durable';
import { writeStagedObject } from './staging';
import {
  moveCappedTempToDest,
  sweepOrphanPeerUploadTemps,
  writeCappedBodyToTempFile,
  writeCappedBufferToTempFile,
  writeCappedResponseToFile,
} from './capped-body';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((entry) => fs.rm(entry, { recursive: true, force: true })));
});

describe('writeCappedResponseToFile', () => {
  test('streams a declared response to disk and hashes it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-response-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'object');
    const result = await writeCappedResponseToFile({
      response: new Response('hello', { headers: { 'Content-Length': '5' } }),
      destPath: dest,
      maxBytes: 10,
      expectedBytes: 5,
    });
    expect(result.size).toBe(5);
    expect(await fs.readFile(dest, 'utf8')).toBe('hello');
  });

  // Next.js strips Content-Length from streamed route responses (chunked).
  test('caps a response without Content-Length by expected size or ceiling', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-response-'));
    cleanup.push(dir);
    const chunked = (text: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        })
      );
    expect(chunked('hello').headers.get('content-length')).toBeNull();

    const known = await writeCappedResponseToFile({
      response: chunked('hello'),
      destPath: path.join(dir, 'known'),
      maxBytes: 10,
      expectedBytes: 5,
    });
    expect(known.size).toBe(5);
    await expect(
      writeCappedResponseToFile({
        response: chunked('hel'),
        destPath: path.join(dir, 'short'),
        maxBytes: 10,
        expectedBytes: 5,
      })
    ).rejects.toThrow(/mismatch/i);

    const unknown = await writeCappedResponseToFile({
      response: chunked('hello'),
      destPath: path.join(dir, 'unknown'),
      maxBytes: 10,
    });
    expect(unknown.size).toBe(5);
    await expect(
      writeCappedResponseToFile({
        response: chunked('hello world, too long'),
        destPath: path.join(dir, 'long'),
        maxBytes: 10,
      })
    ).rejects.toThrow();
    expect((await fs.readdir(dir)).sort()).toEqual(['known', 'unknown']);
  });

  test('enforces the ceiling before reading', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-response-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'object');
    await expect(
      writeCappedResponseToFile({
        response: new Response('hello', { headers: { 'Content-Length': '50' } }),
        destPath: dest,
        maxBytes: 10,
      })
    ).rejects.toThrow(/maximum/i);
  });
});

describe('sweepOrphanPeerUploadTemps', () => {
  test('removes upload temp dirs older than one hour and keeps active ones', async () => {
    const oldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-upload-old-'));
    const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-upload-fresh-'));
    cleanup.push(oldDir, freshDir);
    const oldTime = new Date(Date.now() - 2 * 3600_000);
    await fs.utimes(oldDir, oldTime, oldTime);

    const removed = await sweepOrphanPeerUploadTemps(3600_000);

    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await fs.stat(oldDir).catch(() => null)).toBeNull();
    expect(await fs.stat(freshDir).catch(() => null)).not.toBeNull();
  });
});

describe('writeCappedBodyToTempFile temp root', () => {
  test('writes the temp file under the requested root (same filesystem as the destination)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-temp-root-'));
    try {
      const result = await writeCappedBufferToTempFile(Buffer.from('hello'), 10);
      await result.cleanup();

      const body = Readable.toWeb(Readable.from(Buffer.from('hello'))) as ReadableStream<Uint8Array>;
      const placed = await writeCappedBodyToTempFile(body, 10, root);
      expect(placed.tempPath.startsWith(root + path.sep)).toBe(true);
      expect(placed.size).toBe(5);
      await placed.cleanup();
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('power-loss durability', () => {
  const real = { ...durable };
  const previousRoot = process.env.BACKUP_STORAGE_PATH;
  afterEach(() => {
    Object.assign(durable, real);
    if (previousRoot === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = previousRoot;
  });

  function record(dest: () => string) {
    const calls: string[] = [];
    durable.syncFile = async (file) => {
      await expect(fs.access(dest())).rejects.toThrow();
      calls.push('file');
      await real.syncFile(file);
    };
    durable.syncDir = async (dir) => {
      await fs.access(dest());
      calls.push('dir');
      await real.syncDir(dir);
    };
    return calls;
  }

  test('a received object is flushed before it is moved into place and acknowledged', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-durable-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'object');
    const calls = record(() => dest);
    const upload = await writeCappedBufferToTempFile(Buffer.from('hello'), 10);
    await fs.copyFile(upload.tempPath, path.join(dir, 'temp'));
    await upload.cleanup();
    await moveCappedTempToDest(path.join(dir, 'temp'), dest);
    expect(calls).toEqual(['file', 'dir']);
    expect(await fs.readFile(dest, 'utf8')).toBe('hello');
  });

  test('a staged object is flushed before it is visible to the friend', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-durable-'));
    cleanup.push(dir);
    process.env.BACKUP_STORAGE_PATH = dir;
    await fs.writeFile(path.join(dir, 'src'), 'hello');
    const dest = path.join(dir, 'peers-staging', 'p1', 'object');
    const calls = record(() => dest);
    await writeStagedObject('p1', 'object', path.join(dir, 'src'));
    expect(calls[0]).toBe('file');
    expect(calls).toContain('dir');
  });
});

import { durable } from './durable';
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PROGRESS_INTERVAL_MS, streamResponseToFile, sweepPartialFiles } from './stream';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((entry) => fs.rm(entry, { recursive: true, force: true })));
});

describe('streamResponseToFile', () => {
  test('streams under the declared ceiling', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-stream-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'object');
    const result = await streamResponseToFile({
      response: new Response('payload', { headers: { 'Content-Length': '7' } }),
      destPath: dest,
      maxBytes: 10,
      expectedBytes: 7,
    });
    expect(result.size).toBe(7);
    expect(await fs.readFile(dest, 'utf8')).toBe('payload');
  });

  test('rejects missing or excessive declared lengths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-stream-'));
    cleanup.push(dir);
    await expect(
      streamResponseToFile({
        response: new Response('x'),
        destPath: path.join(dir, 'missing'),
        maxBytes: 10,
      })
    ).rejects.toThrow(/Content-Length/i);
    await expect(
      streamResponseToFile({
        response: new Response('x', { headers: { 'Content-Length': '100' } }),
        destPath: path.join(dir, 'large'),
        maxBytes: 10,
      })
    ).rejects.toThrow(/maximum/i);
  });

  // A proxy in front of the host can re-chunk the body and drop Content-Length.
  test('falls back to the expected size when Content-Length is missing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-stream-'));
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
    expect(chunked('payload').headers.get('content-length')).toBeNull();

    const ok = await streamResponseToFile({
      response: chunked('payload'),
      destPath: path.join(dir, 'ok'),
      maxBytes: 10,
      expectedBytes: 7,
    });
    expect(ok.size).toBe(7);

    await expect(
      streamResponseToFile({
        response: chunked('payload-too-long'),
        destPath: path.join(dir, 'long'),
        maxBytes: 100,
        expectedBytes: 7,
      })
    ).rejects.toThrow(/maximum/i);
    await expect(
      streamResponseToFile({
        response: chunked('pay'),
        destPath: path.join(dir, 'short'),
        maxBytes: 100,
        expectedBytes: 7,
      })
    ).rejects.toThrow(/size mismatch/i);
    expect((await fs.readdir(dir)).sort()).toEqual(['ok']);
  });
});

describe('streamResponseToFile progress', () => {
  const chunked = (parts: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
          controller.close();
        },
      })
    );

  test('default interval is a quarter second', () => {
    expect(PROGRESS_INTERVAL_MS).toBe(250);
  });

  test('throttles callbacks and always reports the final byte count once', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-progress-'));
    cleanup.push(dir);
    const calls: Array<[number, number]> = [];
    const result = await streamResponseToFile({
      response: chunked(['aaa', 'bbb', 'ccc']),
      destPath: path.join(dir, 'object'),
      maxBytes: 100,
      expectedBytes: 9,
      progressIntervalMs: 100,
      now: () => 0,
      onProgress: (done, total) => calls.push([done, total]),
    });
    expect(result.size).toBe(9);
    // The clock never advances, so only the first chunk and the completed total report.
    expect(calls.at(-1)).toEqual([9, 9]);
    expect(calls.filter(([done]) => done === 9)).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(calls.some(([done]) => done === 6)).toBe(false);
  });

  test('reports again once the interval has passed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-progress-'));
    cleanup.push(dir);
    const calls: Array<[number, number]> = [];
    let clock = 0;
    await streamResponseToFile({
      response: chunked(['aaaa', 'bbbb', 'cccc', 'dddd']),
      destPath: path.join(dir, 'object'),
      maxBytes: 100,
      expectedBytes: 16,
      progressIntervalMs: 50,
      now: () => {
        clock += 60;
        return clock;
      },
      onProgress: (done, total) => calls.push([done, total]),
    });
    // Each read lands after the interval, so progress reports more than once.
    const sizes = calls.map(([done]) => done);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(calls.at(-1)).toEqual([16, 16]);
    expect(calls.every(([, total]) => total === 16)).toBe(true);
  });

  test('a throwing progress callback does not fail the download', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-progress-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'object');
    await streamResponseToFile({
      response: chunked(['payload']),
      destPath: dest,
      maxBytes: 100,
      expectedBytes: 7,
      onProgress: () => {
        throw new Error('ui went away');
      },
    });
    expect(await fs.readFile(dest, 'utf8')).toBe('payload');
  });

  test('no callback means nothing to report', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-progress-'));
    cleanup.push(dir);
    const result = await streamResponseToFile({
      response: chunked(['abc']),
      destPath: path.join(dir, 'object'),
      maxBytes: 100,
      expectedBytes: 3,
    });
    expect(result.size).toBe(3);
  });
});

describe('sweepPartialFiles', () => {
  test('removes crash leftovers and keeps real objects', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-sweep-'));
    cleanup.push(dir);
    const objects = path.join(dir, 'objects');
    await fs.mkdir(path.join(objects, 'docs'), { recursive: true });
    await fs.writeFile(path.join(objects, 'docs', 'a.tar.gz.partial-3f0c9a52-1d7e-4b6a-9f31-0a2b4c6d8e10'), 'half');
    await fs.writeFile(path.join(objects, 'b.sql.gz.partial-9b1d2f34-5a6c-4e7f-8a90-b1c2d3e4f506'), 'half');
    await fs.writeFile(path.join(objects, 'docs', 'keep.tar.gz.age'), 'whole');
    const outside = path.join(dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'escaped.partial-7c5e3a19-2b4d-4f60-8172-93a4b5c6d7e8'), 'must stay');
    await fs.symlink(outside, path.join(objects, 'link'));

    expect(await sweepPartialFiles(objects)).toBe(2);

    await expect(fs.access(path.join(objects, 'docs', 'a.tar.gz.partial-3f0c9a52-1d7e-4b6a-9f31-0a2b4c6d8e10'))).rejects.toThrow();
    await expect(fs.access(path.join(objects, 'b.sql.gz.partial-9b1d2f34-5a6c-4e7f-8a90-b1c2d3e4f506'))).rejects.toThrow();
    expect(await fs.readFile(path.join(objects, 'docs', 'keep.tar.gz.age'), 'utf8')).toBe('whole');
    expect(await fs.readFile(path.join(outside, 'escaped.partial-7c5e3a19-2b4d-4f60-8172-93a4b5c6d7e8'), 'utf8')).toBe('must stay');
  });

  test('never removes a stored object whose own name looks like a temp file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-sweep-'));
    cleanup.push(dir);
    const objects = path.join(dir, 'objects');
    await fs.mkdir(path.join(objects, 'b'), { recursive: true });
    const named = 'my.partial-export.tar.gz.age';
    const lookalike = 'x.partial-3f0c9a52-1d7e-4b6a-9f31-0a2b4c6d8e10';
    await fs.writeFile(path.join(objects, 'b', named), 'whole');
    await fs.writeFile(path.join(objects, 'b', lookalike), 'whole');

    expect(await sweepPartialFiles(objects, (key) => key === `b/${lookalike}`)).toBe(0);
    expect((await fs.readdir(path.join(objects, 'b'))).sort()).toEqual([named, lookalike].sort());
  });

  test('returns 0 for a missing objects dir', async () => {
    expect(await sweepPartialFiles('/tmp/lazybro-does-not-exist-objects')).toBe(0);
  });
});

describe('durability', () => {
  const real = { ...durable };
  afterEach(() => {
    Object.assign(durable, real);
  });

  test('bytes and folder entries are flushed before the download reports success', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-durable-'));
    cleanup.push(dir);
    const dest = path.join(dir, 'new', 'deep', 'object');
    const calls: string[] = [];
    durable.syncFile = async (file) => {
      expect(await fs.readFile(file, 'utf8')).toBe('hello');
      await expect(fs.access(dest)).rejects.toThrow();
      calls.push('file');
      await real.syncFile(file);
    };
    durable.syncDir = async (folder) => {
      await fs.access(dest);
      calls.push(path.relative(dir, folder) || '.');
      await real.syncDir(folder);
    };
    await streamResponseToFile({
      response: new Response('hello', { headers: { 'Content-Length': '5' } }),
      destPath: dest,
      maxBytes: 100,
    });
    expect(calls).toEqual(['file', path.join('new', 'deep'), 'new', '.']);
  });

  test('a failed flush fails the download and leaves nothing behind', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-durable-'));
    cleanup.push(dir);
    durable.syncFile = async () => {
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    };
    await expect(
      streamResponseToFile({
        response: new Response('hello', { headers: { 'Content-Length': '5' } }),
        destPath: path.join(dir, 'object'),
        maxBytes: 100,
      })
    ).rejects.toThrow('EIO');
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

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
    await fs.writeFile(path.join(objects, 'docs', 'a.tar.gz.partial-1234'), 'half');
    await fs.writeFile(path.join(objects, 'b.sql.gz.partial-5678'), 'half');
    await fs.writeFile(path.join(objects, 'docs', 'keep.tar.gz.age'), 'whole');
    const outside = path.join(dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'escaped.partial-9999'), 'must stay');
    await fs.symlink(outside, path.join(objects, 'link'));

    expect(await sweepPartialFiles(objects)).toBe(2);

    await expect(fs.access(path.join(objects, 'docs', 'a.tar.gz.partial-1234'))).rejects.toThrow();
    await expect(fs.access(path.join(objects, 'b.sql.gz.partial-5678'))).rejects.toThrow();
    expect(await fs.readFile(path.join(objects, 'docs', 'keep.tar.gz.age'), 'utf8')).toBe('whole');
    expect(await fs.readFile(path.join(outside, 'escaped.partial-9999'), 'utf8')).toBe('must stay');
  });

  test('returns 0 for a missing objects dir', async () => {
    expect(await sweepPartialFiles('/tmp/lazybro-does-not-exist-objects')).toBe(0);
  });
});

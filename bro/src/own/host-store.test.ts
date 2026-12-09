import { describe, expect, test } from 'bun:test';
import type { BroConfig } from '../config';
import { OwnError } from './errors';
import { createHostStore, readBodyCapped } from './host-store';

const MIB = 1024 * 1024;

function config(token: string): BroConfig {
  return { hostBaseUrl: 'http://host.test', outboundToken: token } as unknown as BroConfig;
}

/** A body that keeps producing 64 KiB chunks, counting how many were pulled. */
function endlessBody(counter: { pulled: number }, totalBytes = 256 * MIB): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.pulled * 64 * 1024 >= totalBytes) {
        controller.close();
        return;
      }
      counter.pulled += 1;
      controller.enqueue(new Uint8Array(64 * 1024));
    },
  });
}

describe('host store reads', () => {
  test('a chunked body past the cap is cut off as it streams, not buffered whole', async () => {
    const counter = { pulled: 0 };
    const store = createHostStore({
      getCfg: () => config('tok'),
      fetch: async () => new Response(endlessBody(counter), { status: 200 }),
      retryDelaysMs: [],
    });
    const error = await store.getBytes('v1/f/x/v/manifest.age', MIB).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
    // The cap is 1 MiB: only a handful of 64 KiB chunks should ever be read.
    expect(counter.pulled).toBeLessThan(40);
  });

  test('a declared Content-Length past the cap is refused before any of the body is read', async () => {
    const counter = { pulled: 0 };
    const store = createHostStore({
      getCfg: () => config('tok'),
      fetch: async () =>
        new Response(endlessBody(counter), {
          status: 200,
          headers: { 'Content-Length': String(256 * MIB) },
        }),
      retryDelaysMs: [],
    });
    await expect(store.getBytes('v1/f/x/v/manifest.age', MIB)).rejects.toMatchObject({ code: 'damaged' });
    // A ReadableStream makes one eager pull when it is built; nothing after that is read.
    expect(counter.pulled).toBeLessThanOrEqual(1);
  });

  test('a body within the cap comes back whole', async () => {
    const store = createHostStore({
      getCfg: () => config('tok'),
      fetch: async () => new Response('{"ok":true}', { status: 200 }),
      retryDelaysMs: [],
    });
    const bytes = await store.getBytes('v1/f/x/v/manifest.age', MIB);
    expect(new TextDecoder().decode(bytes)).toBe('{"ok":true}');
  });

  test('readBodyCapped accepts a body of exactly the cap', async () => {
    const body = new Uint8Array(1024).fill(7);
    const out = await readBodyCapped(new Response(body), 1024, 'too large');
    expect(out.byteLength).toBe(1024);
    expect(out[1023]).toBe(7);
  });
});

describe('auth rejections', () => {
  test('a 401 reports the token that was sent, even if the config rotated meanwhile', async () => {
    const cfg = config('tok-old');
    const seen: string[] = [];
    const store = createHostStore({
      getCfg: () => cfg,
      fetch: async () => {
        // The sync loop rotates the token between send and the failure.
        cfg.outboundToken = 'tok-new';
        return new Response('{"error":"revoked"}', { status: 401 });
      },
      onAuthRejected: (token) => seen.push(token),
      retryDelaysMs: [],
    });
    await expect(store.getBytes('v1/f/x/v/manifest.age', 1024)).rejects.toMatchObject({ code: 'not_connected' });
    expect(seen).toEqual(['tok-old']);
  });

  test('a 401 on upload reports the token that was sent', async () => {
    const cfg = config('tok-a');
    const seen: string[] = [];
    const store = createHostStore({
      getCfg: () => cfg,
      fetch: async () => {
        cfg.outboundToken = 'tok-b';
        return new Response('{"error":"revoked"}', { status: 401 });
      },
      onAuthRejected: (token) => seen.push(token),
      retryDelaysMs: [],
    });
    await expect(
      store.put({ key: 'v1/f/x/v/part-0001.age', body: { bytes: new Uint8Array(4) }, size: 4, sha256: 'a'.repeat(64), createOnly: true })
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(seen).toEqual(['tok-a']);
  });
});

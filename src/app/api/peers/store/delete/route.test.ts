import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import * as realDb from '@/lib/db';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realPairing = { ...(await import('@/lib/peer/pairing')) };

let authorized = true;
const peer = { id: 'peer_batch_route', quotaBytes: 1_000_000, usedBytes: 0 };

mock.module('@/lib/peer/pairing', () => ({
  authenticatePeerBearer: async () => (authorized ? { peer, via: 'current' } : null),
  touchPeerSeen: async () => {},
}));
mock.module('@/lib/db', () => ({
  db: {
    update: () => ({
      set: () => ({
        where: async () => undefined,
      }),
    }),
  },
}));

const { POST } = await import('@/app/api/peers/store/delete/route');
const storage = await import('@/lib/peer/storage');

afterAll(() => {
  mock.module('@/lib/peer/pairing', () => realPairing);
  mock.module('@/lib/db', () => realDb);
});

const FOLDER = 'AbC_123-xyz9QRST';
const V1 = '20260102T030405Z-a1b2';
const A = `v1/f/${FOLDER}/${V1}/part-0000.age`;
const B = `v1/f/${FOLDER}/${V1}/manifest.age`;

function post(body: unknown, auth = 'Bearer lbpeer_test'): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/store/delete', {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

let tmp: string;
let prev: string | undefined;

beforeEach(async () => {
  authorized = true;
  prev = process.env.BACKUP_STORAGE_PATH;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-store-delete-'));
  process.env.BACKUP_STORAGE_PATH = tmp;
  await storage.ingestPeerObjectUpload({
    peerId: peer.id,
    objectKey: A,
    quotaBytes: 1_000_000,
    declaredBytes: 4,
    body: new Response(Buffer.from('aaaa')).body,
  });
  await storage.ingestPeerObjectUpload({
    peerId: peer.id,
    objectKey: B,
    quotaBytes: 1_000_000,
    declaredBytes: 4,
    body: new Response(Buffer.from('bbbb')).body,
  });
});

afterEach(async () => {
  if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prev;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('POST /api/peers/store/delete', () => {
  test('deletes the listed keys and prunes the emptied folders', async () => {
    const res = await POST(post({ keys: [A, B, `v1/f/${FOLDER}/${V1}/never.age`] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 2, usedBytes: 0 });
    expect(await fs.stat(path.join(tmp, 'peers', peer.id, 'v1')).catch(() => null)).toBeNull();
  });

  test('a repeated call is idempotent', async () => {
    await POST(post({ keys: [A] }));
    const again = await POST(post({ keys: [A] }));
    expect(again.status).toBe(200);
    expect((await again.json()).deleted).toBe(0);
  });

  test('a key that escapes the namespace refuses the whole batch with 400', async () => {
    const res = await POST(post({ keys: [A, 'v1/../../escape'] }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid object key');
    expect(await fs.stat(storage.peerObjectPath(peer.id, A)).then(() => true, () => false)).toBe(true);
  });

  test('empty, oversized and non-array bodies are 400', async () => {
    expect((await POST(post({ keys: [] }))).status).toBe(400);
    expect((await POST(post({ keys: 'v1/x' }))).status).toBe(400);
    expect((await POST(post({ keys: Array.from({ length: 501 }, (_, i) => `k${i}`) }))).status).toBe(400);
    expect((await POST(post('{not json'))).status).toBe(400);
  });

  test('an unknown bearer is 401', async () => {
    authorized = false;
    expect((await POST(post({ keys: [A] }))).status).toBe(401);
  });
});

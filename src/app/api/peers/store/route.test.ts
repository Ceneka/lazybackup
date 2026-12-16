import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import * as realDb from '@/lib/db';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realPairing = { ...(await import('@/lib/peer/pairing')) };

type PeerRow = {
  id: string;
  remoteBaseUrl: string;
  quotaBytes: number;
  usedBytes: number;
  storeLimitBytes: number | null;
  acceptBackups: boolean;
};

let peer: PeerRow = lazybro();
let authorized = true;

function lazybro(overrides: Partial<PeerRow> = {}): PeerRow {
  return {
    id: 'peer_store_route',
    remoteBaseUrl: '',
    quotaBytes: 1_000_000,
    usedBytes: 0,
    storeLimitBytes: null,
    acceptBackups: true,
    ...overrides,
  };
}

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

const route = await import('@/app/api/peers/store/route');

afterAll(() => {
  mock.module('@/lib/peer/pairing', () => realPairing);
  mock.module('@/lib/db', () => realDb);
});

const FOLDER = 'AbC_123-xyz9QRST';
const VERSION = '20260102T030405Z-a1b2';
const MANIFEST = `v1/f/${FOLDER}/${VERSION}/manifest.age`;
const PART = `v1/f/${FOLDER}/${VERSION}/part-0000.age`;

function sha(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function put(key: string | null, body: Buffer, headers: Record<string, string> = {}): NextRequest {
  const query = key === null ? '' : `?key=${encodeURIComponent(key)}`;
  return new NextRequest(`http://127.0.0.1/api/peers/store${query}`, {
    method: 'PUT',
    body,
    headers: {
      authorization: 'Bearer lbpeer_test',
      'content-length': String(body.byteLength),
      ...headers,
    },
  });
}

function get(query = ''): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/peers/store${query}`, {
    headers: { authorization: 'Bearer lbpeer_test' },
  });
}

function del(key: string): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/peers/store?key=${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer lbpeer_test' },
  });
}

let tmp: string;
let prev: string | undefined;

beforeEach(async () => {
  authorized = true;
  peer = lazybro();
  prev = process.env.BACKUP_STORAGE_PATH;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-store-route-'));
  process.env.BACKUP_STORAGE_PATH = tmp;
});

afterEach(async () => {
  if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prev;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('LazyBro key allowlist on PUT', () => {
  test('a key outside the LazyBro layout is refused with 400 and stores nothing', async () => {
    const res = await route.PUT(put('notes/private.txt', Buffer.from('x')));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/not allowed for a LazyBro peer/);
    expect(await fs.stat(path.join(tmp, 'peers', peer.id)).catch(() => null)).toBeNull();
  });

  test('the exact folder/version layout is accepted', async () => {
    const body = Buffer.from('manifest-bytes');
    const res = await route.PUT(put(MANIFEST, body));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.size).toBe(body.byteLength);
    expect(json.sha256).toBe(sha(body));
  });

  test('a non-LazyBro (full LazyBackup) peer is not restricted to that layout', async () => {
    peer = lazybro({ remoteBaseUrl: 'https://friend.example' });
    const res = await route.PUT(put('anything/at/all.bin', Buffer.from('ok')));
    expect(res.status).toBe(200);
  });
});

describe('owner pause and store cap', () => {
  test('paused backups refuse uploads with 403 but still allow listing and deleting', async () => {
    await route.PUT(put(PART, Buffer.from('keep')));
    peer = lazybro({ acceptBackups: false, usedBytes: 4 });

    const refused = await route.PUT(put(PART, Buffer.from('new')));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('Your friend paused backups to their LazyBackup');

    const list = await route.GET(get());
    expect(list.status).toBe(200);
    expect((await list.json()).acceptBackups).toBe(false);

    const gone = await route.DELETE(del(PART));
    expect(gone.status).toBe(200);
  });

  test('the owner cap is enforced below the agreed quota', async () => {
    peer = lazybro({ quotaBytes: 1_000_000, storeLimitBytes: 10 });
    const res = await route.PUT(put(PART, Buffer.alloc(11, 1)));
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/quota cap of 10 bytes/);
  });

  test('the list reports the effective limit', async () => {
    peer = lazybro({ quotaBytes: 500, storeLimitBytes: 900 });
    const body = await (await route.GET(get())).json();
    expect(body.storeLimitBytes).toBe(500);
    expect(body.acceptBackups).toBe(true);
  });
});

describe('PUT headers', () => {
  test('X-Lazybro-Create-Only returns 409 for an existing key', async () => {
    const first = await route.PUT(put(MANIFEST, Buffer.from('one'), { 'x-lazybro-create-only': '1' }));
    expect(first.status).toBe(200);
    const second = await route.PUT(put(MANIFEST, Buffer.from('two!'), { 'x-lazybro-create-only': '1' }));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'Object already exists' });
  });

  test('X-Lazybro-Sha256 mismatch returns 422 and leaves no file', async () => {
    const res = await route.PUT(
      put(PART, Buffer.from('tampered'), { 'x-lazybro-sha256': sha(Buffer.from('original')) })
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'Checksum mismatch' });
    expect(await fs.stat(path.join(tmp, 'peers', peer.id, 'v1')).catch(() => null)).toBeNull();
  });

  test('X-Lazybro-Sha256 accepts a matching digest in upper case', async () => {
    const body = Buffer.from('exact');
    const res = await route.PUT(put(PART, body, { 'x-lazybro-sha256': sha(body).toUpperCase() }));
    expect(res.status).toBe(200);
  });

  test('a malformed X-Lazybro-Sha256 is a 400', async () => {
    const res = await route.PUT(put(PART, Buffer.from('x'), { 'x-lazybro-sha256': 'not-hex' }));
    expect(res.status).toBe(400);
  });
});

describe('paged listing', () => {
  test('limit and cursor walk the namespace in key order', async () => {
    for (const key of [PART, MANIFEST, `v1/k/${FOLDER}.age`]) {
      expect((await route.PUT(put(key, Buffer.from(key.slice(-6))))).status).toBe(200);
    }

    const first = await (await route.GET(get('?limit=2'))).json();
    expect(first.objects.map((o: { key: string }) => o.key)).toEqual([
      `v1/f/${FOLDER}/${VERSION}/manifest.age`,
      `v1/f/${FOLDER}/${VERSION}/part-0000.age`,
    ]);
    expect(typeof first.nextCursor).toBe('string');

    const second = await (
      await route.GET(get(`?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`))
    ).json();
    expect(second.objects.map((o: { key: string }) => o.key)).toEqual([`v1/k/${FOLDER}.age`]);
    expect(second.nextCursor).toBeNull();
  });

  test('prefix narrows the listing and bad limits are refused', async () => {
    await route.PUT(put(MANIFEST, Buffer.from('m')));
    await route.PUT(put(`v1/k/${FOLDER}.age`, Buffer.from('k')));
    const body = await (await route.GET(get(`?prefix=${encodeURIComponent(`v1/f/${FOLDER}/`)}`))).json();
    expect(body.objects).toHaveLength(1);

    expect((await route.GET(get('?limit=0'))).status).toBe(400);
    expect((await route.GET(get('?limit=99999'))).status).toBe(400);
    expect((await route.GET(get('?prefix=v1%2F..%2Fx'))).status).toBe(400);
  });

  test('without params the response keeps its old fields and adds the new ones', async () => {
    const body = await (await route.GET(get())).json();
    expect(body).toMatchObject({
      peerId: peer.id,
      quotaBytes: peer.quotaBytes,
      usedBytes: 0,
      storeLimitBytes: peer.quotaBytes,
      acceptBackups: true,
      objects: [],
      nextCursor: null,
    });
  });
});

describe('auth', () => {
  test('an unknown bearer is 401 on every verb', async () => {
    authorized = false;
    expect((await route.GET(get())).status).toBe(401);
    expect((await route.PUT(put(MANIFEST, Buffer.from('x')))).status).toBe(401);
    expect((await route.DELETE(del(MANIFEST))).status).toBe(401);
  });
});

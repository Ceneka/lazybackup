import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';

const realPairing = { ...(await import('@/lib/peer/pairing')) };

type MockPeer = { id: string; status: string };
let peer: MockPeer = { id: 'peer_check_route', status: 'active' };
let authorized = true;

mock.module('@/lib/peer/pairing', () => ({
  authenticatePeerBearer: async () =>
    authorized ? { peer, via: 'current' } : null,
  touchPeerSeen: async () => {},
}));

const { POST } = await import('@/app/api/peers/store/check/route');
const { peerDataDir } = await import('@/lib/peer/storage');

afterAll(() => {
  mock.module('@/lib/peer/pairing', () => realPairing);
});

function sha(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function request(body: unknown): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/store/check', {
    method: 'POST',
    headers: {
      authorization: 'Bearer lbpeer_test',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

let tmp: string;
let prev: string | undefined;

beforeEach(async () => {
  authorized = true;
  peer = { id: 'peer_check_route', status: 'active' };
  prev = process.env.BACKUP_STORAGE_PATH;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-store-check-route-'));
  process.env.BACKUP_STORAGE_PATH = tmp;
});

afterEach(async () => {
  if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prev;
  await fs.rm(tmp, { recursive: true, force: true });
});

async function writePeerFile(peerId: string, key: string, data: Buffer) {
  const full = path.join(tmp, 'peers', peerId, key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
  return full;
}

describe('POST /api/peers/store/check', () => {
  test('401 without a valid peer bearer', async () => {
    authorized = false;
    const res = await POST(request({ keys: ['a'] }));
    expect(res.status).toBe(401);
  });

  test('reports exists/size and sha256 only when requested, from the peer namespace', async () => {
    const data = Buffer.from('pack bytes');
    await writePeerFile(peer.id, 'backups/demo/pack.bin', data);
    await writePeerFile('other_peer', 'backups/demo/secret.bin', Buffer.from('secret'));

    const quick = await POST(
      request({ keys: ['backups/demo/pack.bin', 'backups/demo/secret.bin', 'missing.bin'], hash: false })
    );
    expect(quick.status).toBe(200);
    const quickBody = (await quick.json()) as {
      results: Array<{ key: string; exists: boolean; size?: number; sha256?: string; error?: string }>;
    };
    expect(quickBody.results[0]).toEqual({
      key: 'backups/demo/pack.bin',
      exists: true,
      size: data.length,
    });
    expect(quickBody.results[1]).toEqual({
      key: 'backups/demo/secret.bin',
      exists: false,
    });
    expect(quickBody.results[2]).toEqual({ key: 'missing.bin', exists: false });

    // Without the storage folder (disk not mounted) nothing is called missing.
    const root = peerDataDir(peer.id);
    await fs.rename(root, `${root}-away`);
    const away = (await (await POST(request({ keys: ['missing.bin'] }))).json()) as {
      results: Array<{ exists: boolean; error?: string }>;
    };
    await fs.rename(`${root}-away`, root);
    expect(away.results[0]).toMatchObject({ exists: true, error: 'Storage folder not found' });

    const deep = await POST(request({ keys: ['backups/demo/pack.bin'], hash: true }));
    expect(deep.status).toBe(200);
    const deepBody = (await deep.json()) as {
      results: Array<{ key: string; exists: boolean; size?: number; sha256?: string }>;
    };
    expect(deepBody.results[0]).toEqual({
      key: 'backups/demo/pack.bin',
      exists: true,
      size: data.length,
      sha256: sha(data),
    });
  });

  test('never follows symlinks outside the peer namespace and rejects bad keys / batches', async () => {
    const outside = path.join(tmp, 'outside.txt');
    await fs.writeFile(outside, 'outside secret');
    const linkPath = path.join(tmp, 'peers', peer.id, 'link.bin');
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(outside, linkPath);

    const sym = await POST(request({ keys: ['link.bin'], hash: true }));
    expect(sym.status).toBe(200);
    const symBody = (await sym.json()) as {
      results: Array<{ exists: boolean; sha256?: string; error?: string }>;
    };
    expect(symBody.results[0]?.exists).toBe(true);
    expect(symBody.results[0]?.error).toBeTruthy();
    expect(symBody.results[0]?.sha256).toBeUndefined();

    expect((await POST(request({ keys: ['../outside.txt'] }))).status).toBe(400);
    expect((await POST(request({ keys: [] }))).status).toBe(400);
    expect(
      (await POST(request({ keys: Array.from({ length: 101 }, (_, i) => `k${i}`) }))).status
    ).toBe(400);
  });
});

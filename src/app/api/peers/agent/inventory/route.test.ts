import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { PEER_INVENTORY_JSON_LIMIT } from '@/lib/net/capped-json';
import { NextRequest } from 'next/server';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realInventory = { ...(await import('@/lib/peer/inventory')) };
const realPairing = { ...(await import('@/lib/peer/pairing')) };

let authorized = true;
let reported: Array<{ peerId: string; objects: unknown[] }> = [];

mock.module('@/lib/peer/pairing', () => ({
  verifyPeerBearer: async () => (authorized ? { id: 'peer_1', status: 'active' } : null),
  touchPeerSeen: async () => {},
  authenticatePeerBearer: async () => null,
  rotationHintFor: () => ({}),
}));

mock.module('@/lib/peer/inventory', () => ({
  ...realInventory,
  replacePeerInventory: async (peerId: string, objects: unknown[]) => {
    reported.push({ peerId, objects });
  },
}));

const { POST } = await import('@/app/api/peers/agent/inventory/route');

afterAll(() => {
  mock.module('@/lib/peer/pairing', () => realPairing);
  mock.module('@/lib/peer/inventory', () => realInventory);
});

function request(body: unknown, headers: Record<string, string> = {}): NextRequest {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('http://127.0.0.1/api/peers/agent/inventory', {
    method: 'POST',
    headers: {
      authorization: 'Bearer lbpeer_test',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: raw,
  });
}

const ok = (key: string) => ({ objects: [{ key, size: 1, mtime: 1 }] });

describe('peer agent inventory route', () => {
  beforeEach(() => {
    authorized = true;
    reported = [];
  });

  test('rejects an unauthenticated peer with 401 and stores nothing', async () => {
    authorized = false;
    const res = await POST(request(ok('a.age')));
    expect(res.status).toBe(401);
    expect(reported).toEqual([]);
  });

  test('stores a valid report for the authenticated peer', async () => {
    const res = await POST(
      request({
        objects: [
          { key: 'instance/2026-01-01.tar.gz.age', size: 10, mtime: 1_700_000_000_000 },
          { key: 'a/b/c.age', size: 0, mtime: 0 },
        ],
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, count: 2 });
    expect(reported).toHaveLength(1);
    expect(reported[0].peerId).toBe('peer_1');
    expect(reported[0].objects).toHaveLength(2);
  });

  test('accepts an empty inventory (clears the previous report)', async () => {
    const res = await POST(request({ objects: [] }));
    expect(res.status).toBe(200);
    expect(reported[0].objects).toEqual([]);
  });

  const badKeys: Array<[string, string]> = [
    ['empty key', ''],
    ['leading slash', '/etc/passwd'],
    ['dot-dot segment', 'a/../b.age'],
    ['leading dot-dot', '../b.age'],
    ['backslash', 'a\\b.age'],
    ['NUL byte', 'a\u0000b.age'],
    ['too long', 'k'.repeat(1025)],
  ];
  for (const [label, key] of badKeys) {
    test(`rejects ${label} with 400`, async () => {
      const res = await POST(request(ok(key)));
      expect(res.status).toBe(400);
      expect(reported).toEqual([]);
    });
  }

  test('a name that merely contains dots is allowed', async () => {
    const res = await POST(request(ok('backup..v2.age')));
    expect(res.status).toBe(200);
  });

  test('rejects more than 20000 objects', async () => {
    const objects = Array.from({ length: 20_001 }, (_, i) => ({
      key: `k${i}.age`,
      size: 1,
      mtime: 1,
    }));
    const res = await POST(request({ objects }));
    expect(res.status).toBe(400);
    expect(reported).toEqual([]);
  });

  test('rejects negative or fractional size/mtime', async () => {
    const neg = await POST(request({ objects: [{ key: 'a', size: -1, mtime: 1 }] }));
    expect(neg.status).toBe(400);
    const frac = await POST(request({ objects: [{ key: 'a', size: 1.5, mtime: 1 }] }));
    expect(frac.status).toBe(400);
    expect(reported).toEqual([]);
  });

  test('accepts the largest report a friend can hold (over 4 MiB)', async () => {
    const objects = Array.from({ length: 20_000 }, (_, n) => ({ key: `${'x'.repeat(300)}/${n}`, size: 1, mtime: 0 }));
    const res = await POST(request(JSON.stringify({ objects })));
    expect(res.status).toBe(200);
  });

  test('rejects a body over the cap', async () => {
    const huge = 'x'.repeat(PEER_INVENTORY_JSON_LIMIT + 1);
    const res = await POST(request(`{"objects":[],"pad":"${huge}"}`));
    expect(res.status).toBe(413);
    expect(reported).toEqual([]);
  });

  test('rejects malformed JSON with 400', async () => {
    const res = await POST(request('{not json'));
    expect(res.status).toBe(400);
  });
});

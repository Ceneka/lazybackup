import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realStaging = { ...(await import('@/lib/peer/staging')) };
const realRetention = { ...(await import('@/lib/peer/retention')) };
const realRecall = { ...(await import('@/lib/peer/recall')) };
const realPairing = { ...(await import('@/lib/peer/pairing')) };
const realChecks = { ...(await import('@/lib/peer/checks')) };

let authorized = true;
let peerRow: Record<string, unknown> = {};
let staged: Array<{ key: string; size: number; mtime: string }> = [];
let pendingDeletes: Array<{ key: string }> = [];

mock.module('@/lib/peer/pairing', () => ({
  authenticatePeerBearer: async () =>
    authorized ? { peer: { id: 'peer_1', quotaBytes: 100, usedBytes: 0, ...peerRow }, via: 'current' } : null,
  rotationHintFor: () => ({}),
  touchPeerSeen: async () => {},
}));
mock.module('@/lib/peer/recall', () => ({
  listOpenRecallsForPeer: async () => [],
}));
mock.module('@/lib/peer/retention', () => ({
  listPendingDeletesForWork: async () => pendingDeletes,
}));
mock.module('@/lib/peer/staging', () => ({
  listStagedObjects: async () => staged,
  stagingUsedBytes: async () => 0,
}));
mock.module('@/lib/peer/checks', () => ({
  listPendingPeerChecksForWork: async () => [],
}));

const { GET } = await import('@/app/api/peers/agent/work/route');

afterAll(() => {
  mock.module('@/lib/peer/pairing', () => realPairing);
  mock.module('@/lib/peer/recall', () => realRecall);
  mock.module('@/lib/peer/retention', () => realRetention);
  mock.module('@/lib/peer/staging', () => realStaging);
  mock.module('@/lib/peer/checks', () => realChecks);
});

function request(): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/agent/work', {
    headers: { authorization: 'Bearer lbpeer_test' },
  });
}

describe('peer agent work route inventory flag', () => {
  beforeEach(() => {
    authorized = true;
    peerRow = {};
  });

  test('401 without a valid peer bearer', async () => {
    authorized = false;
    const res = await GET(request());
    expect(res.status).toBe(401);
  });

  test('inventory is false when nothing was requested', async () => {
    const body = await (await GET(request())).json();
    expect(body.inventory).toBe(false);
  });

  test('inventory is true when requested and not yet reported', async () => {
    peerRow = { inventoryRequestedAt: new Date(2_000), inventoryReportedAt: null };
    const body = await (await GET(request())).json();
    expect(body.inventory).toBe(true);
  });

  test('inventory is true when the last report predates the request', async () => {
    peerRow = {
      inventoryRequestedAt: new Date(3_000),
      inventoryReportedAt: new Date(1_000),
    };
    const body = await (await GET(request())).json();
    expect(body.inventory).toBe(true);
  });

  test('inventory is cleared once the report is newer than the request', async () => {
    peerRow = {
      inventoryRequestedAt: new Date(1_000),
      inventoryReportedAt: new Date(3_000),
    };
    const body = await (await GET(request())).json();
    expect(body.inventory).toBe(false);
  });
});

describe('peer agent work route with a large backlog', () => {
  const pack = (n: number) =>
    `srv/photos/.lazybackup-chunks/packs/${n.toString(16).padStart(64, '0')}.pack`;

  beforeEach(() => {
    authorized = true;
    peerRow = {};
    staged = [];
    pendingDeletes = [];
  });

  test('stays below the 4 MiB old clients accept, and polls drain everything', async () => {
    // A long destination prefix, as many objects as a peer may hold.
    const long = 'x'.repeat(300);
    staged = Array.from({ length: 13_500 }, (_, n) => ({
      key: `${long}/${pack(n)}`,
      size: 16 * 1024 * 1024,
      mtime: '2026-12-01T00:00:00.000Z',
    }));
    pendingDeletes = Array.from({ length: 6_000 }, (_, n) => ({ key: `${long}/old/${pack(n)}` }));
    let polls = 0;
    while ((staged.length > 0 || pendingDeletes.length > 0) && polls < 100) {
      const text = await (await GET(request())).text();
      expect(Buffer.byteLength(text)).toBeLessThan(4 * 1024 * 1024);
      const body = JSON.parse(text);
      expect(body.pulls.length + body.deletes.length).toBeGreaterThan(0);
      const pulled = new Set(body.pulls.map((p: { key: string }) => p.key));
      const deleted = new Set(body.deletes.map((d: { key: string }) => d.key));
      staged = staged.filter((p) => !pulled.has(p.key));
      pendingDeletes = pendingDeletes.filter((d) => !deleted.has(d.key));
      polls += 1;
    }
    expect(staged).toHaveLength(0);
    expect(pendingDeletes).toHaveLength(0);
  });

  test('an object whose delete is queued is not offered even when that delete is on a later page', async () => {
    pendingDeletes = Array.from({ length: 2_500 }, (_, n) => ({ key: pack(n) }));
    staged = [
      { key: pack(2_499), size: 1, mtime: '2026-12-01T00:00:00.000Z' },
      { key: 'keep.gz', size: 1, mtime: '2026-12-02T00:00:00.000Z' },
    ];
    const body = await (await GET(request())).json();
    expect(body.pulls.map((p: { key: string }) => p.key)).toEqual(['keep.gz']);
    expect(body.deletes.some((d: { key: string }) => d.key === pack(2_499))).toBe(false);
  });
});

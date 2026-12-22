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
  listPendingDeletesForWork: async () => [],
}));
mock.module('@/lib/peer/staging', () => ({
  listStagedObjects: async () => [],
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

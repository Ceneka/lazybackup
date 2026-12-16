import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realSsh = { ...(await import('@/lib/ssh')) };

process.env.NEXT_RUNTIME = 'nodejs';

type ServerRow = Record<string, unknown> | null;
let serverFixture: ServerRow = null;
let testCalls = 0;

mock.module('@/lib/db', () => ({
  db: {
    query: {
      servers: {
        findFirst: async () => serverFixture,
      },
    },
  },
}));

mock.module('@/lib/ssh', () => ({
  testServerBackupCapabilities: async () => {
    testCalls += 1;
    return {
      success: true,
      rsyncAvailable: true,
      scpAvailable: true,
      dockerAvailable: false,
      message: 'Connection successful.',
    };
  },
}));

const { GET, POST } = await import('@/app/api/servers/[id]/test/route');

afterAll(async () => {
  mock.restore();
  const freshDb = await import(`../../../../../lib/db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  mock.module('@/lib/ssh', () => realSsh);
});

beforeEach(() => {
  testCalls = 0;
  serverFixture = {
    id: 'srv-1',
    name: 'source',
    host: '10.0.0.1',
    port: 22,
    username: 'backup',
    authType: 'key',
  };
});

function request(method: 'GET' | 'POST' = 'GET') {
  return new NextRequest('http://127.0.0.1/api/servers/srv-1/test', { method });
}

const context = { params: Promise.resolve({ id: 'srv-1' }) };

describe('/api/servers/[id]/test methods', () => {
  test('GET probes the stored server', async () => {
    const response = await GET(request('GET'), context);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      success: true,
      rsyncAvailable: true,
      authType: 'key',
    });
    expect(testCalls).toBe(1);
  });

  test('POST runs the same stored-endpoint probe (read_only tokens use it)', async () => {
    const response = await POST(request('POST'), context);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      success: true,
      rsyncAvailable: true,
      authType: 'key',
    });
    expect(testCalls).toBe(1);
  });

  test('POST returns 404 for an unknown server, like GET', async () => {
    serverFixture = null;
    const response = await POST(request('POST'), context);
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: string }).error).toBe(
      'Server not found'
    );
  });
});

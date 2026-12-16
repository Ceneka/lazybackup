import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

// Real migrated SQLite file: the purge guard runs against the actual auth and
// peer tables, not hand-written stubs.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peers-route-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStoragePath = process.env.BACKUP_STORAGE_PATH;
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.BACKUP_STORAGE_PATH = path.join(dir, 'storage');

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { GET, POST } = await import('@/app/api/peers/route');
const storage = await import('@/lib/peer/storage');
const { peers } = schema;

const PEER_ID = 'peer_purge_route';
// Purge removes the friend's stored copies under v1/ (their LazyBro layout).
const STORED_KEY = 'v1/f/AbC_123-xyz9QRST/20260102T030405Z-a1b2/manifest.age';

function post(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  await runMigration();
  await testDb.insert(peers).values({
    id: PEER_ID,
    name: 'Friend',
    remoteBaseUrl: '',
    inboundTokenHash: 'h'.repeat(64),
    inboundTokenPrefix: 'lbpeer_x',
    quotaBytes: 1024 * 1024,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

// Each test starts with the stored copy present: --randomize may run the purge first.
beforeEach(async () => {
  await storage.writePeerObject(PEER_ID, STORED_KEY, Buffer.from('data'), 1024 * 1024);
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  client.close();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStoragePath === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStoragePath;
  await fs.rm(dir, { recursive: true, force: true });
});

function get(): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers');
}

describe('GET /api/peers storedBy cache', () => {
  test('reuses the cached storedBy summary between polls instead of walking v1/ again', async () => {
    const firstRes = await GET(get());
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      peers: Array<{ id: string; storedBy: { bytes: number; versions: number } }>;
    };
    const first = firstBody.peers.find((p) => p.id === PEER_ID);
    expect(first?.storedBy.versions).toBe(1);

    const outOfBandDir = path.join(storage.peerDataDir(PEER_ID), 'v1', 'k');
    const outOfBand = path.join(outOfBandDir, 'poll-extra.age');
    await fs.mkdir(outOfBandDir, { recursive: true });
    await fs.writeFile(outOfBand, Buffer.alloc(7, 1));
    try {
      const secondRes = await GET(get());
      expect(secondRes.status).toBe(200);
      const secondBody = (await secondRes.json()) as typeof firstBody;
      const second = secondBody.peers.find((p) => p.id === PEER_ID);
      expect(second?.storedBy.bytes).toBe(first?.storedBy.bytes);
    } finally {
      await fs.rm(outOfBandDir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/peers purgeStoredBackups', () => {
  test('an API token (Authorization header) cannot purge, and nothing is deleted', async () => {
    const res = await POST(
      post(
        { action: 'purgeStoredBackups', peerId: PEER_ID },
        { authorization: 'Bearer lbtok_not_a_browser' }
      )
    );
    expect(res.status).toBe(403);
    expect(await storage.listPeerObjects(PEER_ID)).toHaveLength(1);
  });

  test('a browser session purges the friend stored copies', async () => {
    const res = await POST(post({ action: 'purgeStoredBackups', peerId: PEER_ID }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { purged: boolean };
    expect(body.purged).toBe(true);
    expect(await storage.listPeerObjects(PEER_ID)).toHaveLength(0);
  });

  test('purging an unknown peer is a 404, not a silent success', async () => {
    const res = await POST(post({ action: 'purgeStoredBackups', peerId: 'nobody' }));
    expect(res.status).toBe(404);
  });
});

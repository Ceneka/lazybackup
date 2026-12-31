import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { NextRequest } from 'next/server';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { generatePeerToken } from './tokens';

// Captured by value: named imports are live and would point at the mock below.
const {
  createPinnedLookup: realCreatePinnedLookup,
  pinnedFetch: realPinnedFetch,
} = await import('@/lib/net/pinned-fetch');

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-grace-'));
const prevBackupStorage = process.env.BACKUP_STORAGE_PATH;
process.env.BACKUP_STORAGE_PATH = tmp;

const client = createClient({ url: `file:${path.join(tmp, 'grace.db')}` });
const schema = await import('@/lib/db/schema');
const testDb = drizzle(client, { schema });

type NotifyCall = { url: string; authorization: string | null };
let notifyCalls: NotifyCall[] = [];
let notifyError: Error | null = null;

mock.module('@/lib/db', () => ({ db: testDb }));
mock.module('@/lib/net/pinned-fetch', () => ({
  pinnedFetch: async (url: string, _policy: unknown, init?: { headers?: Record<string, string> }) => {
    notifyCalls.push({ url, authorization: init?.headers?.Authorization ?? null });
    if (notifyError) throw notifyError;
    return new Response(null, { status: 200 });
  },
  createPinnedLookup: realCreatePinnedLookup,
}));

const { POST: disconnectPOST } = await import('@/app/api/peers/agent/disconnect/route');
const {
  listPeers,
  listRemovedPeers,
  purgeExpiredRemovedPeers,
  purgeRemovedPeer,
  removePeer,
  verifyPeerBearer,
} = await import('./pairing');
const { peerDataDir } = await import('./storage');
const { clearPeerUsageCache, getPeerUsage } = await import('./usage-cache');
const { PEER_REMOVED_GRACE_MS } = await import('./types');

const PEER_COLUMNS = `
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  remote_base_url TEXT NOT NULL DEFAULT '',
  remote_peer_id TEXT,
  outbound_token TEXT,
  inbound_token_hash TEXT NOT NULL,
  inbound_token_prefix TEXT NOT NULL,
  inventory_requested_at INTEGER,
  inventory_reported_at INTEGER,
  store_limit_bytes INTEGER,
  accept_backups INTEGER NOT NULL DEFAULT 1,
  remote_client_id TEXT,
  inbound_token TEXT,
  pending_inbound_token TEXT,
  pending_inbound_token_hash TEXT,
  quota_bytes INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  transport TEXT NOT NULL DEFAULT 'mailbox',
  status TEXT NOT NULL DEFAULT 'active',
  last_seen_at INTEGER,
  last_activity_at INTEGER,
  remote_used_bytes INTEGER,
  remote_quota_bytes INTEGER,
  remote_last_error TEXT,
  remote_last_sync_at INTEGER,
  remote_app_version TEXT,
  remote_reported_at INTEGER,
  remote_features TEXT,
  stored_state_unverified_since INTEGER,
  remote_disconnected_at INTEGER,
  purge_after INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
`;

await client.execute(`CREATE TABLE peers (${PEER_COLUMNS})`);
await client.execute(`
  CREATE TABLE peer_invites (
    id TEXT PRIMARY KEY NOT NULL,
    code TEXT NOT NULL UNIQUE,
    secret_hash TEXT NOT NULL,
    quota_bytes INTEGER NOT NULL,
    local_base_url TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at INTEGER NOT NULL,
    peer_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )
`);
await client.execute(`CREATE TABLE peer_recalls (peer_id TEXT NOT NULL)`);
await client.execute(`CREATE TABLE peer_deletes (peer_id TEXT NOT NULL)`);
await client.execute(`CREATE TABLE peer_run_objects (peer_id TEXT NOT NULL)`);
await client.execute(`
  CREATE TABLE backup_configs (
    id TEXT PRIMARY KEY NOT NULL,
    destination_peer_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )
`);
await client.execute(`
  CREATE TABLE backup_history (
    id TEXT PRIMARY KEY NOT NULL,
    version_path TEXT,
    stopped_containers TEXT,
    artifact_path TEXT,
    artifact_removed INTEGER NOT NULL DEFAULT 0,
    artifact_removed_reason TEXT,
    config_snapshot TEXT,
    mailbox_pending INTEGER NOT NULL DEFAULT 0,
    start_time INTEGER NOT NULL DEFAULT (unixepoch()),
    total_size INTEGER,
    transferred_size INTEGER
  )
`);

type Overrides = Partial<typeof schema.peers.$inferInsert>;

async function insertPeer(overrides: Overrides = {}) {
  const inbound = generatePeerToken();
  await testDb.insert(schema.peers).values({
    id: 'peer_a',
    name: 'Friend',
    remoteBaseUrl: '',
    inboundTokenHash: inbound.hash,
    inboundTokenPrefix: inbound.prefix,
    quotaBytes: 1024 * 1024,
    usedBytes: 0,
    transport: 'mailbox',
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  return inbound.token;
}

async function writeStored(peerId: string, bytes: number) {
  const file = path.join(peerDataDir(peerId), 'stored.age');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.alloc(bytes, 1));
  return file;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(
    () => true,
    () => false
  );
}

function disconnectRequest(token?: string): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/agent/disconnect', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeEach(async () => {
  notifyCalls = [];
  notifyError = null;
  for (const table of [
    'peers',
    'peer_invites',
    'peer_recalls',
    'peer_deletes',
    'peer_run_objects',
    'backup_configs',
    'backup_history',
  ]) {
    await client.execute(`DELETE FROM ${table}`);
  }
  for (const dir of ['peers', 'peers-staging', 'peers-recall', 'peers-dedup']) {
    await fs.rm(path.join(tmp, dir), { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (prevBackupStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prevBackupStorage;
  client.close();
  await fs.rm(tmp, { recursive: true, force: true });
  // Bun module mocks are process-wide: put the real modules back for later files.
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  mock.module('@/lib/net/pinned-fetch', () => ({
    pinnedFetch: realPinnedFetch,
    createPinnedLookup: realCreatePinnedLookup,
  }));
});

describe('POST /api/peers/agent/disconnect', () => {
  test('rejects a missing or unknown bearer', async () => {
    await insertPeer();
    expect((await disconnectPOST(disconnectRequest())).status).toBe(401);
    expect((await disconnectPOST(disconnectRequest('lbpeer_nope'))).status).toBe(401);
  });

  test('marks an active friend revoked, stamps the time and drops the outbound token', async () => {
    const token = await insertPeer({ outboundToken: 'lbpeer_out' });
    const before = Date.now();

    const res = await disconnectPOST(disconnectRequest(token));

    expect(res.status).toBe(200);
    const row = await testDb.query.peers.findFirst();
    expect(row?.status).toBe('revoked');
    expect(row?.outboundToken).toBeNull();
    expect(row?.remoteDisconnectedAt).toBeInstanceOf(Date);
    expect(row!.remoteDisconnectedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  test('a second call with the same token is rejected (revoked peers are not authenticated)', async () => {
    const token = await insertPeer();
    expect((await disconnectPOST(disconnectRequest(token))).status).toBe(200);
    expect((await disconnectPOST(disconnectRequest(token))).status).toBe(401);
  });
});

describe('verifyPeerBearer', () => {
  test('accepts an active peer and rejects a removed one', async () => {
    const token = await insertPeer();
    expect((await verifyPeerBearer(`Bearer ${token}`))?.id).toBe('peer_a');

    await testDb
      .update(schema.peers)
      .set({ status: 'removed', purgeAfter: new Date(Date.now() + 60_000) });
    expect(await verifyPeerBearer(`Bearer ${token}`)).toBeNull();
  });
});

describe('removePeer grace period', () => {
  test('keeps a non-empty friend copy for 7 days and deletes our own staging/recall now', async () => {
    const token = await insertPeer();
    const stored = await writeStored('peer_a', 7);
    const staged = path.join(tmp, 'peers-staging', 'peer_a', 'a.age');
    await fs.mkdir(path.dirname(staged), { recursive: true });
    await fs.writeFile(staged, Buffer.alloc(5, 2));

    const before = Date.now();
    const result = await removePeer('peer_a');

    expect(result?.removed).toBe(true);
    expect(result?.keptBytes).toBe(7);
    expect(result?.freedBytes).toBe(5);
    expect(result?.keptUntil).toBeInstanceOf(Date);
    const until = result!.keptUntil!.getTime();
    expect(until).toBeGreaterThanOrEqual(before + PEER_REMOVED_GRACE_MS - 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + PEER_REMOVED_GRACE_MS + 1000);

    const row = await testDb.query.peers.findFirst();
    expect(row?.status).toBe('removed');
    expect(row?.purgeAfter?.getTime()).toBe(until);
    expect(await exists(stored)).toBe(true);
    expect(await exists(staged)).toBe(false);
    expect(await verifyPeerBearer(`Bearer ${token}`)).toBeNull();
  });

  test('deleteNow removes the friend copy and the row immediately', async () => {
    await insertPeer();
    const stored = await writeStored('peer_a', 7);
    clearPeerUsageCache();
    expect((await getPeerUsage('peer_a')).bytes).toBe(7);

    const result = await removePeer('peer_a', { deleteNow: true });

    expect(result).toEqual({
      removed: true,
      disabledBackups: 0,
      freedBytes: 7,
      keptBytes: 0,
      keptUntil: null,
    });
    expect(await testDb.query.peers.findFirst()).toBeUndefined();
    expect(await exists(stored)).toBe(false);
    // Namespace removal invalidated the cache; the next read re-walks.
    expect(await getPeerUsage('peer_a')).toEqual({ bytes: 0, files: 0, dirs: 0 });
  });

  test('an empty friend folder is deleted without a grace period', async () => {
    await insertPeer();
    const result = await removePeer('peer_a');
    expect(result?.keptUntil).toBeNull();
    expect(await testDb.query.peers.findFirst()).toBeUndefined();
  });

  test('removing an already removed friend does not extend its deadline', async () => {
    await insertPeer();
    await writeStored('peer_a', 3);
    const first = await removePeer('peer_a');
    const deadline = first!.keptUntil!.getTime();

    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await removePeer('peer_a');

    expect(second?.keptUntil?.getTime()).toBe(deadline);
    expect((await testDb.query.peers.findFirst())?.purgeAfter?.getTime()).toBe(deadline);
  });

  test('notifies a full-LB friend with our outbound token, but not a LazyBro client', async () => {
    await insertPeer({
      id: 'peer_full',
      remoteBaseUrl: 'https://friend.example',
      outboundToken: 'lbpeer_' + 'b'.repeat(64),
    });
    await insertPeer({ id: 'peer_lazy', remoteBaseUrl: '', outboundToken: 'lbpeer_x' });

    await removePeer('peer_full');
    await removePeer('peer_lazy');

    expect(notifyCalls).toEqual([
      {
        url: 'https://friend.example/api/peers/agent/disconnect',
        authorization: 'Bearer lbpeer_' + 'b'.repeat(64),
      },
    ]);
  });

  test('a failed full-LB notice never blocks the removal', async () => {
    await insertPeer({
      remoteBaseUrl: 'https://friend.example',
      outboundToken: 'lbpeer_' + 'c'.repeat(64),
    });
    notifyError = new Error('socket hang up');

    const result = await removePeer('peer_a', { deleteNow: true });

    expect(result?.removed).toBe(true);
    expect(await testDb.query.peers.findFirst()).toBeUndefined();
  });

  test('list helpers: removed friends leave the active list and appear in the removed list', async () => {
    await insertPeer({ id: 'peer_live', status: 'active' });
    await insertPeer({ id: 'peer_gone', status: 'active' });
    await writeStored('peer_gone', 4);
    await removePeer('peer_gone');

    expect((await listPeers()).map((p) => p.id)).toEqual(['peer_live']);
    const removed = await listRemovedPeers();
    expect(removed.map((p) => p.id)).toEqual(['peer_gone']);
    expect(removed[0]?.purgeAfter).toBeInstanceOf(Date);
  });
});

describe('grace sweep and explicit purge', () => {
  test('purges only removed friends past their deadline', async () => {
    const now = Date.now();
    await insertPeer({ id: 'peer_due', status: 'removed', purgeAfter: new Date(now - 1000) });
    await insertPeer({
      id: 'peer_wait',
      status: 'removed',
      purgeAfter: new Date(now + 60_000),
    });
    await insertPeer({ id: 'peer_live', status: 'active' });
    const dueFile = await writeStored('peer_due', 3);
    const waitFile = await writeStored('peer_wait', 3);
    const liveFile = await writeStored('peer_live', 3);

    expect(await purgeExpiredRemovedPeers(now)).toBe(1);

    const ids = (await client.execute('SELECT id FROM peers ORDER BY id')).rows.map(
      (row) => row.id
    );
    expect(ids).toEqual(['peer_live', 'peer_wait']);
    expect(await exists(dueFile)).toBe(false);
    expect(await exists(waitFile)).toBe(true);
    expect(await exists(liveFile)).toBe(true);
    expect(await purgeExpiredRemovedPeers(now)).toBe(0);
  });

  test('purgeRemovedPeer refuses an active friend and purges a removed one', async () => {
    await insertPeer({ id: 'peer_live', status: 'active' });
    expect(await purgeRemovedPeer('peer_live')).toBeNull();
    expect((await testDb.query.peers.findFirst())?.status).toBe('active');

    await insertPeer({ id: 'peer_gone', status: 'removed', purgeAfter: new Date(Date.now() + 60_000) });
    const stored = await writeStored('peer_gone', 6);
    expect(await purgeRemovedPeer('peer_gone')).toEqual({ freedBytes: 6 });
    expect(await exists(stored)).toBe(false);
    expect(await client.execute("SELECT id FROM peers WHERE id = 'peer_gone'")).toMatchObject({
      rows: [],
    });
  });
});

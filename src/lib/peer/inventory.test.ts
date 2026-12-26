import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realClient = { ...(await import('@/lib/peer/client')) };

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-inventory-'));
const client = createClient({ url: `file:${path.join(tmp, 'inventory.db')}` });
const schema = await import('@/lib/db/schema');
const testDb = drizzle(client, { schema });

let directObjects: Array<{ key: string; size: number; mtime: string }> = [];
let directCalls = 0;

mock.module('@/lib/db', () => ({ db: testDb }));
mock.module('@/lib/peer/client', () => ({
  ...realClient,
  listPeerObjects: async () => {
    directCalls += 1;
    return directObjects;
  },
}));

const {
  getPeerInventory,
  isInventoryPending,
  replacePeerInventory,
  requestPeerInventory,
} = await import('./inventory');

afterAll(() => {
  mock.module('@/lib/db', () => ({ db: testDb }));
  mock.module('@/lib/peer/client', () => realClient);
});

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
  CREATE TABLE peer_inventory (
    peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    reported_at INTEGER NOT NULL
  )
`);
await client.execute(
  `CREATE UNIQUE INDEX peer_inventory_peer_key_uq ON peer_inventory(peer_id, object_key)`
);

async function insertPeer(id: string, transport: 'mailbox' | 'direct' = 'mailbox') {
  await client.execute({
    sql: `INSERT INTO peers (id, name, inbound_token_hash, inbound_token_prefix, quota_bytes, transport)
          VALUES (?, ?, 'h', 'p', 1000, ?)`,
    args: [id, id, transport],
  });
}

describe('peer inventory', () => {
  beforeEach(async () => {
    await client.execute('DELETE FROM peer_inventory');
    await client.execute('DELETE FROM peers');
    directObjects = [];
    directCalls = 0;
    await insertPeer('peer_a');
  });

  test('replace stores objects sorted by key and sets reportedAt', async () => {
    await replacePeerInventory('peer_a', [
      { key: 'z/b.age', size: 2, mtime: 2000 },
      { key: 'a.age', size: 1, mtime: 1000 },
    ]);
    const inv = await getPeerInventory('peer_a');
    expect(inv.objects).toEqual([
      { key: 'a.age', size: 1, mtime: 1000 },
      { key: 'z/b.age', size: 2, mtime: 2000 },
    ]);
    expect(inv.reportedAt).not.toBeNull();
    expect(inv.requestedAt).toBeNull();
    expect(inv.pending).toBe(false);
  });

  test('a second report replaces the first, not merges', async () => {
    await replacePeerInventory('peer_a', [{ key: 'old.age', size: 1, mtime: 1 }]);
    await replacePeerInventory('peer_a', [{ key: 'new.age', size: 3, mtime: 3 }]);
    const inv = await getPeerInventory('peer_a');
    expect(inv.objects.map((o) => o.key)).toEqual(['new.age']);
  });

  test('duplicate keys in one report keep the last entry', async () => {
    await replacePeerInventory('peer_a', [
      { key: 'dup.age', size: 1, mtime: 1 },
      { key: 'dup.age', size: 9, mtime: 9 },
    ]);
    const inv = await getPeerInventory('peer_a');
    expect(inv.objects).toEqual([{ key: 'dup.age', size: 9, mtime: 9 }]);
  });

  test('an empty report clears the previous inventory', async () => {
    await replacePeerInventory('peer_a', [{ key: 'x.age', size: 1, mtime: 1 }]);
    await replacePeerInventory('peer_a', []);
    expect((await getPeerInventory('peer_a')).objects).toEqual([]);
  });

  test('requestPeerInventory is pending until the friend reports after the request', async () => {
    await requestPeerInventory('peer_a');
    const asked = await getPeerInventory('peer_a');
    expect(asked.requestedAt).not.toBeNull();
    expect(asked.pending).toBe(true);

    await replacePeerInventory('peer_a', []);
    const done = await getPeerInventory('peer_a');
    expect(done.pending).toBe(false);
    expect(done.reportedAt!).toBeGreaterThanOrEqual(done.requestedAt!);
  });

  test('a report older than the request does not clear the pending flag', () => {
    expect(isInventoryPending(2000, 1000)).toBe(true);
    expect(isInventoryPending(2000, 2000)).toBe(false);
    expect(isInventoryPending(2000, null)).toBe(true);
    expect(isInventoryPending(null, null)).toBe(false);
  });

  test('direct peers are listed immediately and not left pending', async () => {
    await insertPeer('peer_direct', 'direct');
    directObjects = [{ key: 'd.age', size: 5, mtime: '2024-01-02T03:04:05.000Z' }];
    await requestPeerInventory('peer_direct');
    expect(directCalls).toBe(1);
    const inv = await getPeerInventory('peer_direct');
    expect(inv.pending).toBe(false);
    expect(inv.objects).toEqual([
      { key: 'd.age', size: 5, mtime: Date.parse('2024-01-02T03:04:05.000Z') },
    ]);
  });

  test('requesting inventory for an unknown peer throws', async () => {
    await expect(requestPeerInventory('nope')).rejects.toThrow('Peer not found');
  });

  test('deleting a peer cascades its inventory rows', async () => {
    await replacePeerInventory('peer_a', [{ key: 'x.age', size: 1, mtime: 1 }]);
    await client.execute({ sql: 'DELETE FROM peers WHERE id = ?', args: ['peer_a'] });
    const rows = await testDb
      .select()
      .from(schema.peerInventory)
      .where(eq(schema.peerInventory.peerId, 'peer_a'));
    expect(rows).toEqual([]);
  });
});

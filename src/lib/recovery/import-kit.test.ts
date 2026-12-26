import { afterAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-recovery-kit-'));
const client = createClient({ url: `file:${path.join(tmp, 'kit.db')}` });
const schema = await import('@/lib/db/schema');
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

// Only the columns the recovery code touches; backup_configs is only counted.
await client.execute(`
  CREATE TABLE peers (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    remote_base_url TEXT NOT NULL DEFAULT '',
    remote_peer_id TEXT,
    outbound_token TEXT,
    inbound_token_hash TEXT NOT NULL,
    inbound_token_prefix TEXT NOT NULL,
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
    inventory_requested_at INTEGER,
    inventory_reported_at INTEGER,
    store_limit_bytes INTEGER,
    accept_backups INTEGER NOT NULL DEFAULT 1,
    remote_client_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )
`);
await client.execute('CREATE TABLE backup_configs (id TEXT PRIMARY KEY NOT NULL)');

const { encodeRecoveryKit } = await import('@/lib/peer/recovery-kit-codec');
const { hashPeerToken } = await import('@/lib/peer/tokens');
const { importRecoveryKit } = await import('./import-kit');
const { RecoveryError } = await import('./errors');

afterAll(async () => {
  mock.restore();
  client.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const TOKEN = `lbpeer_${'ab'.repeat(32)}`;

function kitText(peerId: string, name = 'Ana'): string {
  return encodeRecoveryKit({
    peerId,
    name,
    token: TOKEN,
    quotaBytes: 5 * 1024 ** 3,
    transport: 'mailbox',
    remotePeerId: 'remote-1',
    remoteBaseUrl: 'https://friend.example',
    createdAt: new Date().toISOString(),
  });
}

async function resetTables(): Promise<void> {
  await client.execute('DELETE FROM peers');
  await client.execute('DELETE FROM backup_configs');
}

describe('importRecoveryKit', () => {
  test('creates the friend row on a fresh instance with the kit token', async () => {
    await resetTables();
    const result = await importRecoveryKit(`Here is my kit: ${kitText('peer-fresh')}`);
    expect(result).toEqual({ peerId: 'peer-fresh', name: 'Ana' });

    const row = await testDb.query.peers.findFirst({ where: eq(schema.peers.id, 'peer-fresh') });
    expect(row?.status).toBe('active');
    expect(row?.inboundTokenHash).toBe(hashPeerToken(TOKEN));
    expect(row?.inboundToken).toBe(TOKEN);
    expect(row?.inboundTokenPrefix).toBe(`${TOKEN.slice(0, 12)}…`);
    expect(row?.outboundToken).toBeNull();
    expect(row?.remoteBaseUrl).toBe('https://friend.example');
    expect(row?.quotaBytes).toBe(5 * 1024 ** 3);
    expect(row?.inventoryRequestedAt).toBeInstanceOf(Date);
  });

  test('refuses when the instance has backup configs', async () => {
    await resetTables();
    await client.execute("INSERT INTO backup_configs (id) VALUES ('cfg-1')");
    const error = await importRecoveryKit(kitText('peer-x')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RecoveryError);
    expect((error as RecoveryError).status).toBe(409);
    expect(await testDb.query.peers.findFirst({ where: eq(schema.peers.id, 'peer-x') })).toBeUndefined();
  });

  test('refuses when another friend is already present', async () => {
    await resetTables();
    await client.execute(
      `INSERT INTO peers (id, name, inbound_token_hash, inbound_token_prefix, quota_bytes)
       VALUES ('someone-else', 'Other', 'h', 'p', 1)`
    );
    const error = await importRecoveryKit(kitText('peer-y')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RecoveryError);
    expect((error as RecoveryError).status).toBe(409);
  });

  test('a retry with the same friend on a still-empty instance is allowed', async () => {
    await resetTables();
    await importRecoveryKit(kitText('peer-retry'));
    await expect(importRecoveryKit(kitText('peer-retry'))).resolves.toEqual({
      peerId: 'peer-retry',
      name: 'Ana',
    });
    const rows = await testDb.select().from(schema.peers);
    expect(rows.length).toBe(1);
  });

  test('rejects text that is not a kit', async () => {
    await resetTables();
    await expect(importRecoveryKit('nothing to see here')).rejects.toThrow('Recovery kit not found');
  });
});

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

// Real migrated SQLite file: pairing re-match, the clientId column and the
// owner controls run against the actual schema, not a hand-written table.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-pairing-lazybro-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStoragePath = process.env.BACKUP_STORAGE_PATH;
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.BACKUP_STORAGE_PATH = path.join(dir, 'storage');

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

const realUrlGuard = { ...(await import('@/lib/net/url-guard-resolve')) }; // copy: Bun patches the live namespace when mocked
mock.module('@/lib/db', () => ({ db: testDb }));
// Host-mode pairs resolve their URL; keep tests offline.
mock.module('@/lib/net/url-guard-resolve', () => ({
  ...realUrlGuard,
  validatePeerUrlResolved: async (url: string) => ({ ok: true, url }),
}));
const { runMigration } = await import('@/lib/db/migrate');
const pairing = await import('./pairing');
const { generatePeerToken, hashInviteSecret, hashRemoteClientId } = await import('./tokens');
const { peerInvites, peers } = schema;
const { eq } = await import('drizzle-orm');

const GB = 1024 * 1024 * 1024;
const QUOTA_GB = 10;
const QUOTA = QUOTA_GB * GB;
/** A fresh 43-char base64url client id (32 random bytes), as a LazyBro sends. */
function newClientId(): string {
  return randomBytes(32).toString('base64url');
}

/** Unique suffix so each test owns its own friends and invites. */
let seq = 0;
function uniq(label: string): string {
  seq += 1;
  return `${label}-${Date.now().toString(36)}-${seq}`;
}

async function createPendingInvite(id: string, secret: string): Promise<string> {
  const code = `CODE-${id}`;
  await testDb.insert(peerInvites).values({
    id,
    code,
    secretHash: hashInviteSecret(secret),
    quotaBytes: QUOTA,
    localBaseUrl: 'https://host.example',
    label: 'Host',
    status: 'pending',
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date(),
  });
  return code;
}

async function pairAs(
  id: string,
  acceptor: { peerId: string; clientId?: string; mode?: 'client' | 'host'; baseUrl?: string }
): Promise<string> {
  const secret = `secret-${id}`;
  const code = await createPendingInvite(id, secret);
  const result = await pairing.completePairFromAcceptor({
    code,
    secret,
    acceptor: {
      peerId: acceptor.peerId,
      mode: acceptor.mode ?? 'client',
      ...(acceptor.baseUrl ? { baseUrl: acceptor.baseUrl } : {}),
      label: 'Their LazyBro',
      inboundToken: generatePeerToken().token,
      quotaBytes: QUOTA,
      ...(acceptor.clientId ? { clientId: acceptor.clientId } : {}),
    },
  });
  return result.peerId;
}

/** Simulates the bro going offline: the host marks the row revoked. */
async function disconnect(peerId: string): Promise<void> {
  await pairing.revokePeer(peerId);
}

beforeAll(async () => {
  await runMigration();
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  mock.module('@/lib/net/url-guard-resolve', () => realUrlGuard);
  client.close();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStoragePath === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStoragePath;
  await fs.rm(dir, { recursive: true, force: true });
});

describe('re-pairing a LazyBro by stable client id', () => {
  test('a new pairing stores only the SHA-256 of the client id', async () => {
    const clientId = newClientId();
    const peerId = await pairAs(uniq('inv'), { peerId: uniq('bro'), clientId });
    const row = await pairing.findPeerRow(peerId);
    expect(row?.remoteClientId).toBe(hashRemoteClientId(clientId));
    expect(row?.remoteClientId).not.toBe(clientId);
    expect(row?.remoteClientId).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.remoteBaseUrl).toBe('');
  });

  test('a disconnected bro re-pairs onto its own row and namespace, even with a new peer id', async () => {
    const clientId = newClientId();
    const original = await pairAs(uniq('inv'), { peerId: uniq('bro-old'), clientId });
    await disconnect(original);
    const newPeerId = uniq('bro-new');
    const again = await pairAs(uniq('inv'), { peerId: newPeerId, clientId });
    expect(again).toBe(original);
    const row = await pairing.findPeerRow(again);
    expect(row?.status).toBe('active');
    expect(row?.remotePeerId).toBe(newPeerId);
    expect(row?.remoteClientId).toBe(hashRemoteClientId(clientId));
  });

  test('a live row is never taken over by a second request presenting the same client id', async () => {
    const clientId = newClientId();
    const victimPeer = uniq('bro-victim');
    const victim = await pairAs(uniq('inv'), { peerId: victimPeer, clientId });
    const before = await pairing.findPeerRow(victim);

    const attacker = await pairAs(uniq('inv'), { peerId: uniq('bro-attacker'), clientId });
    expect(attacker).not.toBe(victim);

    const after = await pairing.findPeerRow(victim);
    expect(after?.status).toBe('active');
    expect(after?.remotePeerId).toBe(victimPeer);
    expect(after?.outboundToken).toBe(before?.outboundToken);
    expect(after?.inboundTokenHash).toBe(before?.inboundTokenHash);
    expect(after?.remoteClientId).toBe(hashRemoteClientId(clientId));
  });

  test('an old bro without a client id still matches by its peer id and keeps the stored client id', async () => {
    const clientId = newClientId();
    const peerId = uniq('bro-legacy');
    const original = await pairAs(uniq('inv'), { peerId, clientId });
    const again = await pairAs(uniq('inv'), { peerId });
    expect(again).toBe(original);
    expect((await pairing.findPeerRow(again))?.remoteClientId).toBe(hashRemoteClientId(clientId));
  });

  test('a different client id does not take over a live row that shares the peer id', async () => {
    const peerId = uniq('bro-fallback');
    const original = await pairAs(uniq('inv'), { peerId, clientId: newClientId() });
    const again = await pairAs(uniq('inv'), { peerId, clientId: newClientId() });
    expect(again).not.toBe(original);
    expect((await pairing.findPeerRow(original))?.status).toBe('active');
  });

  test('a disconnected row with a different client id is not reclaimed by peer id', async () => {
    const peerId = uniq('bro-stale');
    const original = await pairAs(uniq('inv'), { peerId, clientId: newClientId() });
    await disconnect(original);
    const again = await pairAs(uniq('inv'), { peerId, clientId: newClientId() });
    expect(again).not.toBe(original);
    expect((await pairing.findPeerRow(original))?.status).toBe('revoked');
  });

  test('an unknown client id and unknown peer id is a new friend', async () => {
    const existing = await pairAs(uniq('inv'), { peerId: uniq('bro'), clientId: newClientId() });
    const other = await pairAs(uniq('inv'), { peerId: uniq('bro-fresh'), clientId: newClientId() });
    expect(other).not.toBe(existing);
  });

  test('a friend without a client id gets no client id stored', async () => {
    const peerId = await pairAs(uniq('inv'), { peerId: uniq('bro-none') });
    expect((await pairing.findPeerRow(peerId))?.remoteClientId).toBeNull();
  });

  test('kind is sticky: a LazyBro row is never re-paired as a full LazyBackup host', async () => {
    const peerId = uniq('bro-kind');
    const clientId = newClientId();
    const lazybro = await pairAs(uniq('inv'), { peerId, clientId });
    await disconnect(lazybro);
    const host = await pairAs(uniq('inv'), {
      peerId,
      mode: 'host',
      baseUrl: 'https://friend.example',
    });
    expect(host).not.toBe(lazybro);
    expect((await pairing.findPeerRow(lazybro))?.remoteBaseUrl).toBe('');
    expect((await pairing.findPeerRow(lazybro))?.status).toBe('revoked');
    expect((await pairing.findPeerRow(host))?.remoteBaseUrl).toBe('https://friend.example');
  });

  test('kind is sticky: a full LazyBackup host row is never re-paired as a LazyBro', async () => {
    const peerId = uniq('host-kind');
    const host = await pairAs(uniq('inv'), {
      peerId,
      mode: 'host',
      baseUrl: 'https://kind-host.example',
    });
    await disconnect(host);
    const lazybro = await pairAs(uniq('inv'), { peerId, clientId: newClientId() });
    expect(lazybro).not.toBe(host);
    expect((await pairing.findPeerRow(host))?.remoteBaseUrl).toBe('https://kind-host.example');
  });

  test('a legacy row with no stored client id is adopted by its peer id and gains the hash', async () => {
    const peerId = uniq('bro-adopt');
    const legacy = await pairAs(uniq('inv'), { peerId });
    expect((await pairing.findPeerRow(legacy))?.remoteClientId).toBeNull();
    const clientId = newClientId();
    const adopted = await pairAs(uniq('inv'), { peerId, clientId });
    expect(adopted).toBe(legacy);
    expect((await pairing.findPeerRow(adopted))?.remoteClientId).toBe(hashRemoteClientId(clientId));
  });
});

describe('remote client id migration', () => {
  test('plaintext 43-char client ids are hashed in place, once', async () => {
    const plain = newClientId();
    const id = uniq('bro-plain');
    await testDb.insert(peers).values({
      id,
      name: 'Legacy bro',
      remoteBaseUrl: '',
      remotePeerId: uniq('remote'),
      inboundTokenHash: 'x'.repeat(64),
      inboundTokenPrefix: 'lbpeer_x',
      quotaBytes: QUOTA,
      status: 'active',
      remoteClientId: plain,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await runMigration();
    const once = await testDb.query.peers.findFirst({ where: eq(peers.id, id) });
    expect(once?.remoteClientId).toBe(hashRemoteClientId(plain));

    await runMigration();
    const twice = await testDb.query.peers.findFirst({ where: eq(peers.id, id) });
    expect(twice?.remoteClientId).toBe(hashRemoteClientId(plain));
  });
});

describe('owner controls on a LazyBro peer', () => {
  test('store cap is min(quota, cap), reverts to the quota, and never raises it', async () => {
    const id = await pairAs(uniq('inv'), { peerId: uniq('bro-cap'), clientId: newClientId() });
    const capped = await pairing.setPeerStoreLimit(id, 2);
    expect(capped?.storeLimitBytes).toBe(2 * GB);
    expect(capped?.storeLimitCustomBytes).toBe(2 * GB);

    const above = await pairing.setPeerStoreLimit(id, 50);
    expect(above?.storeLimitBytes).toBe(QUOTA);

    const reset = await pairing.setPeerStoreLimit(id, null);
    expect(reset?.storeLimitBytes).toBe(QUOTA);
    expect(reset?.storeLimitCustomBytes).toBeNull();
  });

  test('pausing backups flips the switch and back', async () => {
    const id = await pairAs(uniq('inv'), { peerId: uniq('bro-pause'), clientId: newClientId() });
    const paused = await pairing.setPeerAcceptBackups(id, false);
    expect(paused?.acceptBackups).toBe(false);
    expect((await pairing.findPeerRow(id))?.acceptBackups).toBe(false);

    const resumed = await pairing.setPeerAcceptBackups(id, true);
    expect(resumed?.acceptBackups).toBe(true);
  });

  test('a new friend starts accepting backups with no custom cap', async () => {
    const id = await pairAs(uniq('inv'), { peerId: uniq('bro-default'), clientId: newClientId() });
    const row = await pairing.findPeerRow(id);
    expect(row?.acceptBackups).toBe(true);
    expect(row?.storeLimitBytes).toBeNull();
  });

  test('unknown peers return null instead of creating anything', async () => {
    expect(await pairing.setPeerStoreLimit('missing', 1)).toBeNull();
    expect(await pairing.setPeerAcceptBackups('missing', false)).toBeNull();
    expect(await pairing.findPeerRow('missing')).toBeNull();
  });
});

/**
 * What a Bro Space friend really holds, against what this host believes:
 * re-pairing after a disconnect, runs that reuse staged packs, retention while
 * nothing is delivered, and staging while the friend is offline.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

const previousStorage = process.env.BACKUP_STORAGE_PATH;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-delivery-'));
process.env.BACKUP_STORAGE_PATH = path.join(root, 'backups');
await fs.mkdir(process.env.BACKUP_STORAGE_PATH, { recursive: true });

const realDb = { ...(await import('@/lib/db')) };
const client = createClient({ url: `file:${path.join(root, 'data.db')}`, timeout: 5000 });
const db = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db }));
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();

const { backupConfigs, backupHistory, peerDeletes, peerInvites, peerRecalls, peerRunObjects, peers } = schema;
const { CHUNKER_V1, serializeChunkManifest } = await import('@/lib/dedup');
const { PeerChunkStore, deletePeerObjectKeys } = await import('./dedup-peer-store');
const { cleanupPeerRunObjectsForHistory } = await import('./dedup-peer-cleanup');
const { completePeerMailboxAck } = await import('./history');
const { reconcileDeliveryAfterSuccess } = await import('./mailbox-reconcile');
const { findReusableArtifact } = await import('./unchanged-skip');
const { replacePeerInventory } = await import('@/lib/peer/inventory');
const { listCatalogIndexes } = await import('@/lib/peer/dedup-catalog');
const pairing = await import('@/lib/peer/pairing');
const { ensureRecall, expireRecallsForObject } = await import('@/lib/peer/recall');
const { applyPeerDestinationRetention, completePeerDeleteAck, listPendingDeletesForWork } = await import(
  '@/lib/peer/retention'
);
const { deleteStagedObject, listStagedObjects, writeStagedObject } = await import('@/lib/peer/staging');
const { generatePeerToken, hashInviteSecret } = await import('@/lib/peer/tokens');

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  client.close();
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  await fs.rm(root, { recursive: true, force: true });
});

const PEER = 'peer_a';
const CONFIG = 'cfg';
const BASE = 'srv/app';
const QUOTA = 1024 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

async function peerRow() {
  return (await db.query.peers.findFirst({ where: eq(peers.id, PEER) }))!;
}

async function stagedKeys() {
  return (await listStagedObjects(PEER)).map((object) => object.key).sort();
}

/** The friend pulls one object: receipt accepted, staged copy dropped. */
async function ack(key: string) {
  await completePeerMailboxAck(PEER, key);
  await deleteStagedObject(PEER, key);
}

async function history(id: string) {
  return (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, id) }))!;
}

const versionName = (day: number) => `2026-11-${String(day).padStart(2, '0')}_03-00-00`;
const startOf = (day: number) => new Date(Date.UTC(2026, 10, day, 3));

async function insertRun(id: string, day: number, key: string, pending: boolean, dedup = false) {
  await db.insert(backupHistory).values({
    id,
    configId: CONFIG,
    startTime: startOf(day),
    endTime: startOf(day),
    status: 'success',
    artifactPath: `peer://${PEER}/${key}`,
    mailboxPending: pending,
    configSnapshot: JSON.stringify({ enableDedup: dedup, destinationPath: BASE }),
  });
}

const manifestKey = (day: number) => `${BASE}/${versionName(day)}/app.tar.gz.chunks.json`;
const packKey = (content: string) => `${BASE}/.lazybackup-chunks/packs/${sha(content)}.pack`;
const indexKey = (content: string) => `${BASE}/.lazybackup-chunks/index/${sha(content)}.idx`;

/** One deduplicated run: uploads `fresh` packs, references `reused` ones, writes its history row. */
async function dedupRun(id: string, day: number, fresh: string[], reused: string[] = []) {
  await insertRun(id, day, manifestKey(day), true, true);
  await db.update(backupHistory).set({ status: 'running' }).where(eq(backupHistory.id, id));
  const store = new PeerChunkStore({ peer: await peerRow(), base: BASE, historyId: id, configId: CONFIG });
  for (const content of fresh) {
    const file = path.join(root, `pack-${sha(content)}`);
    await fs.writeFile(file, content);
    await store.putPack(sha(content), file);
    await store.putIndex(
      `${sha(content)}.idx`,
      Buffer.from(
        JSON.stringify({
          format: 'lazybackup-chunk-index',
          version: 1,
          pack: sha(content),
          packSize: content.length,
          encryption: 'none',
          chunks: [[sha(`chunk ${content}`), 0, content.length]],
        })
      )
    );
  }
  const all = [...fresh, ...reused];
  await store.putManifest(
    `${versionName(day)}/app.tar.gz.chunks.json`,
    serializeChunkManifest({
      format: 'lazybackup-chunks',
      version: 2,
      createdAt: startOf(day).toISOString(),
      archive: 'app.tar.gz',
      encoding: 'gzip-members',
      encryption: null,
      chunker: { ...CHUNKER_V1 },
      packs: all.map(sha).sort(),
      store: '../.lazybackup-chunks',
      chunks: all.map((content) => sha(`chunk ${content}`)),
      rawSize: 1,
      contentSha256: sha('all'),
    })
  );
  await db.update(backupHistory).set({ status: 'success' }).where(eq(backupHistory.id, id));
  await reconcileDeliveryAfterSuccess({
    executor: db,
    historyId: id,
    configId: CONFIG,
    artifactPath: `peer://${PEER}/${manifestKey(day)}`,
    mailboxPending: true,
    notifyDelivered: () => {},
  });
  return store;
}

async function usableIndexes() {
  const store = new PeerChunkStore({ peer: await peerRow(), base: BASE, historyId: 'probe', configId: CONFIG });
  return (await store.listIndexes()).map((info) => info.name).sort();
}

async function stagePlain(id: string, day: number) {
  const key = `${BASE}/${versionName(day)}/dump.sql.gz.age`;
  const file = path.join(root, id);
  await fs.writeFile(file, `dump ${id}`);
  await writeStagedObject(PEER, key, file);
  await insertRun(id, day, key, true);
  return key;
}

async function retain(keep: number, currentKey: string) {
  await applyPeerDestinationRetention({
    configId: CONFIG,
    peer: await peerRow(),
    destinationPath: BASE,
    enableVersioning: true,
    versionsToKeep: keep,
    extraObjects: [{ key: currentKey, mtimeMs: Date.now() }],
  });
}

const offeredDeletes = async () => (await listPendingDeletesForWork(PEER)).map((d) => d.key).sort();

/** The friend's LazyBro accepts a new invite, from the same install. */
async function pairAgain() {
  // An active friend is never taken over by an invite: the old pairing ended first.
  await pairing.revokePeer(PEER);
  const secret = 'secret-secret-secret-secret-1234';
  const code = `code-${Math.random().toString(36).slice(2)}`;
  await db.insert(peerInvites).values({
    id: code,
    code,
    secretHash: hashInviteSecret(secret),
    label: 'Me',
    localBaseUrl: 'https://lb.example.com',
    quotaBytes: QUOTA,
    status: 'pending',
    expiresAt: new Date(Date.now() + DAY),
    createdAt: new Date(),
  });
  const paired = await pairing.completePairFromAcceptor({
    code,
    secret,
    acceptor: {
      peerId: 'remote',
      mode: 'client',
      label: 'Their LazyBro',
      inboundToken: generatePeerToken().token,
      quotaBytes: QUOTA,
      clientId: 'c'.repeat(43),
    },
  });
  expect(paired.peerId).toBe(PEER);
}

beforeEach(async () => {
  for (const table of [peerRunObjects, peerDeletes, peerRecalls, backupHistory, backupConfigs, peerInvites, peers]) {
    await db.delete(table);
  }
  await fs.rm(process.env.BACKUP_STORAGE_PATH!, { recursive: true, force: true });
  await fs.mkdir(process.env.BACKUP_STORAGE_PATH!, { recursive: true });
  const token = generatePeerToken();
  await db.insert(peers).values({
    id: PEER,
    name: 'Sam',
    remoteBaseUrl: '',
    remotePeerId: 'remote',
    remoteClientId: createHash('sha256').update('c'.repeat(43)).digest('hex'),
    outboundToken: 'out',
    inboundTokenHash: token.hash,
    inboundTokenPrefix: token.prefix,
    quotaBytes: QUOTA,
    usedBytes: 0,
    transport: 'mailbox',
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(backupConfigs).values({
    id: CONFIG,
    name: 'App',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/app',
    destinationKind: 'peer',
    destinationPeerId: PEER,
    destinationPath: BASE,
    schedule: '0 3 * * *',
    enableVersioning: true,
    versionsToKeep: 2,
  });
});

describe('after a friend disconnects or pairs again', () => {
  async function deliveredRun() {
    await dedupRun('run1', 1, ['old']);
    for (const key of await stagedKeys()) await ack(key);
    expect((await history('run1')).mailboxPending).toBe(false);
    expect(await usableIndexes()).toEqual([`${sha('old')}.idx`]);
  }

  test('LazyBro deleted its copies: history says so at once and no pack is reused', async () => {
    await deliveredRun();
    await pairing.markRemoteDisconnected(PEER);
    const run = await history('run1');
    expect(run.artifactRemoved).toBe(true);
    expect(run.artifactRemovedReason).toContain('no longer has this version');
    await pairAgain();
    expect(await usableIndexes()).toEqual([]);
    expect((await peerRow()).inventoryRequestedAt).not.toBeNull();
  });

  test('a run still completely staged at the disconnect stays and is delivered later', async () => {
    await dedupRun('run1', 1, ['old']);
    await pairing.markRemoteDisconnected(PEER);
    expect((await history('run1')).artifactRemoved).toBe(false);
    await pairAgain();
    for (const key of await stagedKeys()) await ack(key);
    expect((await history('run1')).mailboxPending).toBe(false);
  });

  test('a run half delivered at the disconnect is not completed by the rest', async () => {
    await dedupRun('run1', 1, ['old', 'more']);
    await ack(packKey('old'));
    await pairing.markRemoteDisconnected(PEER);
    expect((await history('run1')).artifactRemoved).toBe(true);
    expect(await stagedKeys()).not.toContain(manifestKey(1));
  });

  test('re-pair without a goodbye: nothing old is reused until the friend lists what it has', async () => {
    await deliveredRun();
    await pairAgain();
    expect(await usableIndexes()).toEqual([]);
    expect((await history('run1')).artifactRemoved).toBe(false);

    // A run in between starts fresh and is reusable itself.
    await dedupRun('run2', 2, ['new']);
    expect(await usableIndexes()).toEqual([`${sha('new')}.idx`]);

    // The friend's list still has everything of run1.
    await replacePeerInventory(
      PEER,
      [packKey('old'), indexKey('old'), manifestKey(1)].map((key) => ({ key, size: 1, mtime: 0 }))
    );
    expect((await history('run1')).artifactRemoved).toBe(false);
    expect(await usableIndexes()).toEqual([`${sha('old')}.idx`, `${sha('new')}.idx`].sort());
    expect((await peerRow()).storedStateUnverifiedSince).toBeNull();
  });

  test('the list lacks a pack: its runs are marked and the pack is uploaded again', async () => {
    await deliveredRun();
    const recall = await ensureRecall({ peerId: PEER, objectKey: packKey('old'), historyId: 'run1' });
    await pairAgain();
    await replacePeerInventory(PEER, [{ key: manifestKey(1), size: 1, mtime: 0 }]);
    expect((await history('run1')).artifactRemoved).toBe(true);
    expect(await listCatalogIndexes(PEER, BASE)).toEqual([]);
    // The leftover manifest is freed, and nobody waits for the lost pack any more.
    expect(await offeredDeletes()).toContain(manifestKey(1));
    const row = await db.query.peerRecalls.findFirst({ where: eq(peerRecalls.id, recall.id) });
    expect(row!.status).toBe('expired');
  });

  test('a list the owner asked for without a re-pair changes no history', async () => {
    await deliveredRun();
    await replacePeerInventory(PEER, []);
    expect((await history('run1')).artifactRemoved).toBe(false);
  });

  test('a run that crosses the disconnect fails instead of referencing lost packs', async () => {
    await deliveredRun();
    const store = new PeerChunkStore({ peer: await peerRow(), base: BASE, historyId: 'run2', configId: CONFIG });
    await pairing.markRemoteDisconnected(PEER);
    await pairAgain();
    await expect(store.putManifest('x.chunks.json', Buffer.from('{}'))).rejects.toThrow(
      'closed or renewed during this backup'
    );
  });

  test('an unchanged archive from before the re-pair is sent again', async () => {
    const key = `${BASE}/${versionName(1)}/dump.sql.gz.age`;
    await insertRun('prev', 1, key, false);
    await db
      .update(backupHistory)
      .set({
        sourceSha256: 'same',
        artifactSha256: 'cipher',
        startTime: new Date(Date.now() - 60_000),
        artifactUploadedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(backupHistory.id, 'prev'));
    const find = () =>
      findReusableArtifact({
        configId: CONFIG,
        currentHistoryId: 'now',
        sourceSha256: 'same',
        artifactPath: `peer://${PEER}/${BASE}/${versionName(2)}/dump.sql.gz.age`,
        versioned: true,
      });
    expect(await find()).not.toBeNull();
    await pairAgain();
    expect(await find()).toBeNull();
  });
});

describe('a run that reuses packs of an earlier run', () => {
  test('is delivered only when the reused pack arrived too', async () => {
    await dedupRun('run1', 1, ['shared']);
    await dedupRun('run2', 2, ['own'], ['shared']);
    // The friend refuses the shared pack (its disk is full) and takes the rest.
    for (const key of await stagedKeys()) if (key !== packKey('shared')) await ack(key);
    expect((await history('run1')).mailboxPending).toBe(true);
    expect((await history('run2')).mailboxPending).toBe(true);
    await ack(packKey('shared'));
    expect((await history('run1')).mailboxPending).toBe(false);
    expect((await history('run2')).mailboxPending).toBe(false);
  });

  test('does not wait for packs that arrived before it started', async () => {
    await dedupRun('run1', 1, ['shared']);
    for (const key of await stagedKeys()) await ack(key);
    await dedupRun('run2', 2, [], ['shared']);
    expect(await stagedKeys()).toEqual([manifestKey(2)]);
    await ack(manifestKey(2));
    expect((await history('run2')).mailboxPending).toBe(false);
  });

  test('a pack that is awaited but no longer staged is not built upon', async () => {
    await dedupRun('run1', 1, ['shared']);
    await deleteStagedObject(PEER, packKey('shared'));
    expect(await usableIndexes()).toEqual([]);
  });

  test('cleaning up a failed run leaves the reused pack of the earlier one', async () => {
    await dedupRun('run1', 1, ['shared']);
    await dedupRun('run2', 2, ['own'], ['shared']);
    await cleanupPeerRunObjectsForHistory('run2');
    const staged = await stagedKeys();
    expect(staged).toContain(packKey('shared'));
    expect(staged).not.toContain(packKey('own'));
  });
});

describe('retention while newer versions are not delivered', () => {
  test('plain archives: the last delivered version waits for a newer one to arrive', async () => {
    const v1 = await stagePlain('v1', 1);
    const v2 = await stagePlain('v2', 2);
    await ack(v1);
    await ack(v2);
    const v3 = await stagePlain('v3', 3);
    await retain(1, v3);
    // v1 may go: v2 is on the friend's disk. v2 has to wait.
    expect(await offeredDeletes()).toEqual([v1]);
    await completePeerDeleteAck(PEER, v1);
    const v4 = await stagePlain('v4', 4);
    await retain(1, v4);
    expect(await offeredDeletes()).not.toContain(v2);
    expect((await history('v2')).artifactRemoved).toBe(false);
    await ack(v4);
    expect(await offeredDeletes()).toContain(v2);
  });

  test('deduplicated versions: the last delivered manifest and its packs stay', async () => {
    await dedupRun('run1', 1, ['one']);
    for (const key of await stagedKeys()) await ack(key);
    await dedupRun('run2', 2, ['two']);
    await retain(1, manifestKey(2));
    expect(await offeredDeletes()).toEqual([]);
    const store = new PeerChunkStore({ peer: await peerRow(), base: BASE, historyId: 'gc', configId: CONFIG });
    expect(await store.listManifests()).toContain(`${versionName(1)}/app.tar.gz.chunks.json`);
    for (const key of await stagedKeys()) await ack(key);
    await dedupRun('run3', 3, ['three']);
    await retain(1, manifestKey(3));
    expect(await offeredDeletes()).toEqual([manifestKey(1)]);
  });

  test('deletes an older LazyBackup already queued are held, chunk objects included', async () => {
    await dedupRun('run1', 1, ['one']);
    for (const key of await stagedKeys()) await ack(key);
    await dedupRun('run2', 2, ['two']);
    await deletePeerObjectKeys({
      peer: await peerRow(),
      keys: [manifestKey(1), packKey('one'), indexKey('one'), 'other/old.age'],
    });
    expect(await offeredDeletes()).toEqual(['other/old.age']);
    // It is the only copy, so it can still be restored; the delete then waits for the recall.
    const recall = await ensureRecall({ peerId: PEER, objectKey: manifestKey(1) });
    expect(recall.status).toBe('pending');
    await expect(ensureRecall({ peerId: PEER, objectKey: 'other/old.age' })).rejects.toThrow(
      /queued for deletion/
    );
    for (const key of await stagedKeys()) await ack(key);
    expect(await offeredDeletes()).not.toContain(manifestKey(1));
    // The restore keeps polling although a newer version has arrived.
    expect((await ensureRecall({ peerId: PEER, objectKey: manifestKey(1) })).id).toBe(recall.id);
    await expireRecallsForObject(PEER, manifestKey(1));
    await expect(ensureRecall({ peerId: PEER, objectKey: manifestKey(1) })).rejects.toThrow(
      /queued for deletion/
    );
    expect(await offeredDeletes()).toEqual(
      [manifestKey(1), packKey('one'), indexKey('one'), 'other/old.age'].sort()
    );
  });

  test('a version the user deletes goes even when it is the last one', async () => {
    const v1 = await stagePlain('v1', 1);
    await ack(v1);
    await deletePeerObjectKeys({ peer: await peerRow(), keys: [v1] });
    expect(await offeredDeletes()).toEqual([]);
    await db.delete(backupHistory).where(eq(backupHistory.id, 'v1'));
    expect(await offeredDeletes()).toEqual([v1]);
  });
});

describe('staging while the friend is offline', () => {
  test('stays at the number of versions to keep', async () => {
    const v1 = await stagePlain('v1', 1);
    await ack(v1);
    for (let day = 2; day <= 9; day += 1) {
      const key = await stagePlain(`v${day}`, day);
      await retain(2, key);
      expect((await stagedKeys()).length).toBeLessThanOrEqual(2);
    }
    expect(await stagedKeys()).toHaveLength(2);
    // Never left this host: gone for good, with the reason. The delivered one stays.
    const dropped = await history('v3');
    expect(dropped.artifactRemoved).toBe(true);
    expect(dropped.mailboxPending).toBe(false);
    expect(dropped.artifactRemovedReason).toContain('before your friend picked it up');
    expect((await history('v1')).artifactRemoved).toBe(false);
    expect(await offeredDeletes()).not.toContain(v1);
  });

  test('a pull that was already running is cleaned up on the friend', async () => {
    const v1 = await stagePlain('v1', 1);
    const v2 = await stagePlain('v2', 2);
    await retain(1, v2);
    expect(await stagedKeys()).toEqual([v2]);
    expect(await offeredDeletes()).toEqual([v1]);
  });
});

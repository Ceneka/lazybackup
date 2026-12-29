/**
 * Unchanged-upload skip across encryption key changes: recovery recipients
 * added/removed, active key rotation (including a key change between snapshot
 * and encryption), old rows without a fingerprint, unencrypted runs, S3 and
 * Bro Space (forced encryption).
 */
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { useMigratedTestDb } from '@/lib/db/test-db';

setDefaultTimeout(30_000);
process.env.NEXT_RUNTIME = 'nodejs';

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-skip-enc-'));
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllowPrivate = process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
process.env.BACKUP_STORAGE_PATH = path.join(work, 'storage');
process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';
await fs.mkdir(process.env.BACKUP_STORAGE_PATH, { recursive: true });

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;
const { backupConfigs, backupHistory, peers, s3Profiles } = schema;

const { startFakeS3 } = await import('@/lib/s3/testing/fake-s3');
const s3 = startFakeS3();
const { allowPrivateEndpoint: _allow, ...profileFields } = s3.profile;
await db.insert(s3Profiles).values({ id: 'p1', name: 'fake', ...profileFields });

const { createBackupHistoryEntry } = await import('@/lib/backup/history');
const {
  addRecoveryRecipient,
  createAgeKey,
  deleteRecoveryRecipient,
} = await import('@/lib/crypto/keys');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { recipientSetFingerprint } = await import('@/lib/crypto/recipient-fingerprint');
const { materializeLocalArtifact } = await import('@/lib/backup/materialize');
const { landLocalFileArtifact } = await import('@/lib/backup/land-file');
const { decryptLocalFile } = await import('@/lib/crypto/files');
const {
  decideReusableFromPreviousRun,
  unchangedSkipReuploadLogLine,
} = await import('@/lib/backup/unchanged-skip');
const {
  parseRestoreSnapshot,
  snapshotEncryptsWithAge,
} = await import('@/lib/backup/restore-snapshot');

const PEER_ID = 'peer-keys';
const PREFIX = 'skip-keys';

afterAll(async () => {
  await s3.stop();
  await testDb.close();
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
  else process.env.ALLOW_PRIVATE_S3_ENDPOINTS = previousAllowPrivate;
  await fs.rm(work, { recursive: true, force: true });
});

beforeEach(async () => {
  s3.objects.clear();
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(schema.ageKeys);
  await db.delete(schema.ageRecoveryRecipients);
  await db.delete(peers);
  await db.delete(schema.peerDeletes);
  await fs.rm(path.join(process.env.BACKUP_STORAGE_PATH!, 'peer-staging'), {
    recursive: true,
    force: true,
  });
});

async function saveConfig(
  id: string,
  overrides: Partial<typeof backupConfigs.$inferInsert> = {}
): Promise<string> {
  await db.insert(backupConfigs).values({
    id,
    name: id,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/tmp/source',
    destinationKind: 's3',
    destinationS3ProfileId: 'p1',
    destinationPath: PREFIX,
    schedule: '0 0 * * *',
    enableEncryption: true,
    ...overrides,
  });
  return id;
}

async function savePeerConfig(id: string): Promise<string> {
  await db.insert(peers).values({
    id: PEER_ID,
    name: 'Bro',
    inboundTokenHash: 'hash',
    inboundTokenPrefix: 'lbpeer_aaa…',
    quotaBytes: 1024 * 1024,
    transport: 'mailbox',
    status: 'active',
  });
  return saveConfig(id, {
    destinationKind: 'peer',
    destinationS3ProfileId: null,
    destinationPeerId: PEER_ID,
    destinationPath: PREFIX,
    enableEncryption: false,
  });
}

async function getRow(id: string) {
  return (await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
  }))!;
}

async function markSuccess(
  historyId: string,
  landed: Awaited<ReturnType<typeof landLocalFileArtifact>>,
  sourceSha256: string
) {
  await db
    .update(backupHistory)
    .set({
      status: 'success',
      artifactPath: landed.artifactPath,
      artifactSha256: landed.artifactSha256,
      sourceSha256,
      artifactUploadedAt: landed.artifactUploadedAt ?? new Date(),
      artifactSize: landed.size ?? null,
      mailboxPending: false,
    })
    .where(eq(backupHistory.id, historyId));
}

async function runS3(
  historyId: string,
  configId: string,
  options: { encrypted: boolean; content?: string; prefix?: string; archiveName?: string }
) {
  const plain = path.join(work, `src-${historyId}`);
  await fs.writeFile(plain, options.content ?? 'same archive bytes\n');
  const materialized = await materializeLocalArtifact({
    enableEncryption: options.encrypted,
    archiveName: options.archiveName ?? 'app.sql.gz',
    localPath: plain,
    hashSource: true,
    historyId,
  });
  try {
    const landed = await landLocalFileArtifact({
      localFilePath: materialized.localPath,
      archiveName: materialized.archiveName,
      destinationKind: 's3',
      s3DestProfile: s3.profile,
      s3DestinationPrefix: options.prefix ?? `${PREFIX}-${configId}`,
      unchangedSkip: {
        configId,
        historyId,
        encrypted: materialized.encrypted,
        sourceSha256: materialized.sourceSha256,
      },
      knownSha256: materialized.artifactSha256,
    });
    await markSuccess(historyId, landed, materialized.sourceSha256!);
    return { landed, materialized, plain };
  } finally {
    for (const temp of materialized.tmpPaths) {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
}

async function runPeer(historyId: string, configId: string, content = 'peer bytes\n') {
  const plain = path.join(work, `peer-src-${historyId}`);
  await fs.writeFile(plain, content);
  const materialized = await materializeLocalArtifact({
    enableEncryption: true,
    archiveName: 'app.sql.gz',
    localPath: plain,
    hashSource: true,
    historyId,
  });
  const peer = (await db.query.peers.findFirst({ where: eq(peers.id, PEER_ID) }))!;
  try {
    const landed = await landLocalFileArtifact({
      localFilePath: materialized.localPath,
      archiveName: materialized.archiveName,
      destinationKind: 'peer',
      destinationPeer: peer,
      peerPrefix: `${PREFIX}-${configId}`,
      clearStalePeerDeletes: true,
      unchangedSkip: {
        configId,
        historyId,
        encrypted: materialized.encrypted,
        sourceSha256: materialized.sourceSha256,
      },
      knownSha256: materialized.artifactSha256,
    });
    await markSuccess(historyId, landed, materialized.sourceSha256!);
    return { landed, materialized };
  } finally {
    for (const temp of materialized.tmpPaths) {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
}

function s3KeyOf(artifactPath: string): string {
  const prefix = `s3://${s3.profile.bucket}/`;
  expect(artifactPath.startsWith(prefix)).toBe(true);
  return artifactPath.slice(prefix.length);
}

async function decryptS3Object(artifactPath: string, identity: string): Promise<string> {
  const bytes = s3.objects.get(s3KeyOf(artifactPath));
  expect(bytes).toBeDefined();
  const dir = await fs.mkdtemp(path.join(work, 'decrypt-'));
  try {
    const encrypted = path.join(dir, 'artifact.age');
    const plain = path.join(dir, 'artifact.tar.gz');
    await fs.writeFile(encrypted, bytes!);
    await decryptLocalFile(encrypted, identity, plain);
    return await fs.readFile(plain, 'utf8');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function fingerprintOf(historyId: string): Promise<string | null | undefined> {
  const row = await getRow(historyId);
  return parseRestoreSnapshot(row.configSnapshot)?.encryptionRecipientsHash;
}

describe('recipientSetFingerprint', () => {
  test('is sha256 of sorted, de-duplicated recipients', async () => {
    const first = await generateAgeKeyPair();
    const second = await generateAgeKeyPair();
    const a = recipientSetFingerprint([second.recipient, first.recipient, second.recipient]);
    const b = recipientSetFingerprint([first.recipient, second.recipient]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(recipientSetFingerprint([first.recipient])).not.toBe(a);
  });
});

describe('unchanged skip across encryption key changes', () => {
  test('adding a recovery recipient uploads again and decrypts with only the new key', async () => {
    const active = await createAgeKey({ label: 'A' });
    const configId = await saveConfig('cfg-add');
    const run1 = await createBackupHistoryEntry(configId);
    const first = await runS3(run1.id, configId, { encrypted: true });
    expect(first.landed.uploadSkipped).toBeUndefined();
    expect(await fingerprintOf(run1.id)).toBe(recipientSetFingerprint([active.recipient]));

    const recovery = await generateAgeKeyPair();
    await addRecoveryRecipient({ label: 'R', recipient: recovery.recipient });
    const run2 = await createBackupHistoryEntry(configId);
    const second = await runS3(run2.id, configId, { encrypted: true });
    expect(second.landed.uploadSkipped).toBeUndefined();
    expect(second.landed.stdout).toContain(
      'Unchanged archive uploaded again: encryption keys changed since the last upload'
    );
    expect(await fingerprintOf(run2.id)).toBe(
      recipientSetFingerprint([active.recipient, recovery.recipient])
    );
    expect(await decryptS3Object(second.landed.artifactPath, recovery.identity)).toBe(
      'same archive bytes\n'
    );
  });

  test('removing a recovery recipient uploads again and updates the fingerprint', async () => {
    const active = await createAgeKey({ label: 'A' });
    const recovery = await generateAgeKeyPair();
    const added = await addRecoveryRecipient({ label: 'R', recipient: recovery.recipient });
    const configId = await saveConfig('cfg-remove');
    const run1 = await createBackupHistoryEntry(configId);
    await runS3(run1.id, configId, { encrypted: true });
    expect(await fingerprintOf(run1.id)).toBe(
      recipientSetFingerprint([active.recipient, recovery.recipient])
    );

    await deleteRecoveryRecipient(added.id);
    const run2 = await createBackupHistoryEntry(configId);
    const second = await runS3(run2.id, configId, { encrypted: true });
    expect(second.landed.uploadSkipped).toBeUndefined();
    expect(second.landed.stdout).toContain('encryption keys changed since the last upload');
    expect(await fingerprintOf(run2.id)).toBe(recipientSetFingerprint([active.recipient]));
    expect(await decryptS3Object(second.landed.artifactPath, active.identity)).toBe(
      'same archive bytes\n'
    );
  });

  test('rotating the active key after the snapshot still records and uses the new key', async () => {
    const activeA = await createAgeKey({ label: 'A' });
    const configId = await saveConfig('cfg-rotate');
    const run1 = await createBackupHistoryEntry(configId);
    await runS3(run1.id, configId, { encrypted: true });
    expect(await fingerprintOf(run1.id)).toBe(recipientSetFingerprint([activeA.recipient]));

    // Snapshot is created while A is still active, then B becomes active before
    // encryption: the stored fingerprint must follow the key actually used.
    const run2 = await createBackupHistoryEntry(configId);
    expect(await fingerprintOf(run2.id)).toBe(recipientSetFingerprint([activeA.recipient]));
    const activeB = await createAgeKey({ label: 'B' });
    const second = await runS3(run2.id, configId, { encrypted: true });
    expect(await fingerprintOf(run2.id)).toBe(recipientSetFingerprint([activeB.recipient]));
    expect(second.landed.uploadSkipped).toBeUndefined();
    expect(second.landed.stdout).toContain(
      'Unchanged archive uploaded again: encryption keys changed since the last upload'
    );
    expect(await decryptS3Object(second.landed.artifactPath, activeB.identity)).toBe(
      'same archive bytes\n'
    );

    // With B already active and recorded, the next unchanged run skips safely.
    const run3 = await createBackupHistoryEntry(configId);
    const third = await runS3(run3.id, configId, { encrypted: true });
    expect(third.landed.uploadSkipped).toBe(true);
    expect(await fingerprintOf(run3.id)).toBe(recipientSetFingerprint([activeB.recipient]));
  });

  test('a previous row without a fingerprint is not reused by an encrypted run', async () => {
    await createAgeKey({ label: 'A' });
    const configId = await saveConfig('cfg-old');
    const run1 = await createBackupHistoryEntry(configId);
    await runS3(run1.id, configId, { encrypted: true });
    const row = await getRow(run1.id);
    const snapshot = JSON.parse(row.configSnapshot!);
    delete snapshot.encryptionRecipientsHash;
    await db
      .update(backupHistory)
      .set({ configSnapshot: JSON.stringify(snapshot) })
      .where(eq(backupHistory.id, run1.id));

    const run2 = await createBackupHistoryEntry(configId);
    const second = await runS3(run2.id, configId, { encrypted: true });
    expect(second.landed.uploadSkipped).toBeUndefined();
    // Never claim the keys changed when the old row simply did not record them.
    expect(second.landed.stdout).toContain(
      'the previous upload did not record its encryption keys'
    );
    expect(second.landed.stdout).not.toContain('encryption keys changed');
  });

  test('unencrypted runs keep skipping while their snapshots have no fingerprint', async () => {
    const configId = await saveConfig('cfg-plain', { enableEncryption: false });
    const run1 = await createBackupHistoryEntry(configId);
    expect(await fingerprintOf(run1.id)).toBeUndefined();
    await runS3(run1.id, configId, { encrypted: false });
    const run2 = await createBackupHistoryEntry(configId);
    const second = await runS3(run2.id, configId, { encrypted: false });
    expect(second.landed.uploadSkipped).toBe(true);
    expect(second.landed.stdout).not.toContain('encryption keys changed');
    expect(await fingerprintOf(run2.id)).toBeUndefined();
  });

  test('changing between encrypted and plain uploads again both ways', async () => {
    await createAgeKey({ label: 'A' });
    const prefix = `${PREFIX}-toggle`;
    const plainConfig = await saveConfig('cfg-toggle-plain', { enableEncryption: false });
    const encryptedConfig = await saveConfig('cfg-toggle-enc', { enableEncryption: true });

    // Plain first, stored under the same artifact name the encrypted run uses
    // (`app.sql.gz.age`), so only the encryption state differs.
    const plainRun = await createBackupHistoryEntry(plainConfig);
    await runS3(plainRun.id, plainConfig, {
      encrypted: false,
      prefix,
      archiveName: 'app.sql.gz.age',
    });
    await db
      .update(backupHistory)
      .set({ configId: encryptedConfig })
      .where(eq(backupHistory.id, plainRun.id));

    const encryptedRun = await createBackupHistoryEntry(encryptedConfig);
    const encrypted = await runS3(encryptedRun.id, encryptedConfig, {
      encrypted: true,
      prefix,
    });
    expect(encrypted.landed.uploadSkipped).toBeUndefined();
    expect(encrypted.landed.stdout).toContain(
      'encryption settings changed since the last upload'
    );

    // Encrypted first, then plain: never reuse the ciphertext.
    await db
      .update(backupHistory)
      .set({ configId: plainConfig })
      .where(eq(backupHistory.id, encryptedRun.id));
    const plainAgainRun = await createBackupHistoryEntry(plainConfig);
    const plainAgain = await runS3(plainAgainRun.id, plainConfig, {
      encrypted: false,
      prefix,
      archiveName: 'app.sql.gz.age',
    });
    expect(plainAgain.landed.uploadSkipped).toBeUndefined();
    expect(plainAgain.landed.stdout).toContain(
      'encryption settings changed since the last upload'
    );
  });

  test('Bro Space forced encryption records a fingerprint and uploads again after a key change', async () => {
    const activeA = await createAgeKey({ label: 'A' });
    const configId = await savePeerConfig('cfg-peer');
    const run1 = await createBackupHistoryEntry(configId);
    const snapshot1 = parseRestoreSnapshot((await getRow(run1.id)).configSnapshot)!;
    expect(snapshotEncryptsWithAge(snapshot1)).toBe(true);
    expect(snapshot1.encryptionRecipientsHash).toBe(
      recipientSetFingerprint([activeA.recipient])
    );
    const first = await runPeer(run1.id, configId);
    expect(first.landed.uploadSkipped).toBeUndefined();
    expect(first.landed.mailboxPending).toBe(true);

    const run2 = await createBackupHistoryEntry(configId);
    const second = await runPeer(run2.id, configId);
    expect(second.landed.uploadSkipped).toBe(true);

    const activeB = await createAgeKey({ label: 'B' });
    const run3 = await createBackupHistoryEntry(configId);
    const third = await runPeer(run3.id, configId);
    expect(third.landed.uploadSkipped).toBeUndefined();
    expect(third.landed.stdout).toContain(
      'Unchanged archive uploaded again: encryption keys changed since the last upload'
    );
    expect(await fingerprintOf(run3.id)).toBe(recipientSetFingerprint([activeB.recipient]));
  });
});

describe('decideReusableFromPreviousRun encryption rules', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const artifactPath = `peer://${PEER_ID}/${PREFIX}/app.sql.gz`;
  const snapshot = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 1,
      sourceType: 'path',
      sourceKind: 'local',
      sourcePath: '/srv/app',
      destinationKind: 'peer',
      destinationPath: PREFIX,
      enableEncryption: true,
      ...overrides,
    });
  const previous = {
    id: 'prev',
    status: 'success',
    startTime: new Date('2026-11-30T12:00:00Z'),
    artifactPath,
    artifactSha256: 'cipher',
    sourceSha256: 'plain',
    artifactUploadedAt: new Date('2026-11-30T12:00:00Z'),
    mailboxPending: false,
    artifactRemoved: false,
    deliveryError: null,
  };
  const expected = { sourceSha256: 'plain', artifactPath, now };

  test('same encrypted recipients reuse; a changed set refuses without a false log line for legacy rows', () => {
    const hashA = recipientSetFingerprint(['age1a']);
    const hashB = recipientSetFingerprint(['age1b']);
    expect(snapshotEncryptsWithAge(JSON.parse(snapshot()))).toBe(true);
    expect(snapshotEncryptsWithAge(JSON.parse(snapshot({
      sourceType: 'lazybackup_instance',
      enableEncryption: true,
    })))).toBe(false);

    expect(
      decideReusableFromPreviousRun(
        { ...previous, configSnapshot: snapshot({ encryptionRecipientsHash: hashA }) },
        { ...expected, configSnapshot: snapshot({ encryptionRecipientsHash: hashA }) }
      )
    ).toMatchObject({ reusable: { historyId: 'prev' }, reuploadReason: null });

    expect(
      decideReusableFromPreviousRun(
        { ...previous, configSnapshot: snapshot({ encryptionRecipientsHash: hashA }) },
        { ...expected, configSnapshot: snapshot({ encryptionRecipientsHash: hashB }) }
      )
    ).toEqual({ reusable: null, reuploadReason: 'encryption-keys-changed' });

    const missing = decideReusableFromPreviousRun(
      { ...previous, configSnapshot: snapshot() },
      { ...expected, configSnapshot: snapshot({ encryptionRecipientsHash: hashB }) }
    );
    expect(missing).toEqual({ reusable: null, reuploadReason: 'previous-fingerprint-missing' });
    expect(unchangedSkipReuploadLogLine(missing.reuploadReason!)).not.toContain(
      'encryption keys changed'
    );
  });

  test('one encrypted and one plain never reuse', () => {
    const hash = recipientSetFingerprint(['age1a']);
    const s3Base = {
      destinationKind: 's3',
      destinationS3ProfileId: 'p1',
      destinationS3Location: 'https://example.test|bucket',
    };
    const plain = snapshot({ ...s3Base, enableEncryption: false });
    const encrypted = snapshot({
      ...s3Base,
      enableEncryption: true,
      encryptionRecipientsHash: hash,
    });
    const s3Path = 's3://bucket/key';
    const s3Expected = { ...expected, artifactPath: s3Path };
    const s3Previous = { ...previous, artifactPath: s3Path };
    expect(
      decideReusableFromPreviousRun(
        { ...s3Previous, configSnapshot: plain },
        { ...s3Expected, configSnapshot: encrypted }
      )
    ).toEqual({ reusable: null, reuploadReason: 'encryption-changed' });
    expect(
      decideReusableFromPreviousRun(
        { ...s3Previous, configSnapshot: encrypted },
        { ...s3Expected, configSnapshot: plain }
      )
    ).toEqual({ reusable: null, reuploadReason: 'encryption-changed' });
  });
});

import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

// SQLite and rsync on a loaded disk can exceed the 5 s default.
setDefaultTimeout(30_000);

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-unchanged-skip-'));
const prevBackupStorage = process.env.BACKUP_STORAGE_PATH;
process.env.BACKUP_STORAGE_PATH = tmp;

const client = createClient({ url: `file:${path.join(tmp, 'skip.db')}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

await client.execute(`
  CREATE TABLE backup_history (
    id TEXT PRIMARY KEY NOT NULL,
    config_id TEXT NOT NULL,
    start_time INTEGER NOT NULL,
    status TEXT NOT NULL,
    version_path TEXT,
    stopped_containers TEXT,
    artifact_path TEXT,
    artifact_sha256 TEXT,
    artifact_size INTEGER,
    config_snapshot TEXT,
    source_sha256 TEXT,
    upload_skipped INTEGER NOT NULL DEFAULT 0,
    artifact_uploaded_at INTEGER,
    mailbox_pending INTEGER NOT NULL DEFAULT 0,
    artifact_removed INTEGER NOT NULL DEFAULT 0,
    delivery_error TEXT
  )
`);
await client.execute(`
  CREATE TABLE peers (
    id TEXT PRIMARY KEY NOT NULL,
    stored_state_unverified_since INTEGER
  )
`);
await client.execute(`
  CREATE TABLE peer_deletes (
    id TEXT PRIMARY KEY NOT NULL,
    peer_id TEXT NOT NULL,
    object_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    acked_at INTEGER
  )
`);

const { startFakeS3 } = await import('@/lib/s3/testing/fake-s3');
const { landLocalFileArtifact } = await import('@/lib/backup/land-file');
const {
  reusableFromPreviousRun,
  sameArtifactSlot,
  unchangedSkipEligible,
  UNCHANGED_SKIP_MAX_AGE_MS,
} = await import('@/lib/backup/unchanged-skip');
const { stagedObjectExists } = await import(`../peer/staging.ts?real=${Date.now()}`);
const { sha256File } = await import('@/lib/peer/digest');

const PEER_ID = 'peer_skip';
const PREFIX = 'backups/db';
const ARCHIVE = 'app.sql.gz';
const ARTIFACT_PATH = `peer://${PEER_ID}/${PREFIX}/${ARCHIVE}`;

function peerRow() {
  return {
    id: PEER_ID,
    name: 'Bro',
    remoteBaseUrl: '',
    remotePeerId: 'remote_peer',
    outboundToken: 'lbpeer_' + 'a'.repeat(64),
    inboundTokenHash: 'hash',
    inboundTokenPrefix: 'lbpeer_aaa…',
    quotaBytes: 1024 * 1024,
    usedBytes: 0,
    transport: 'mailbox' as const,
    status: 'active' as const,
    lastSeenAt: null,
    lastActivityAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function writeSource(content: string): Promise<string> {
  const file = path.join(tmp, `src-${Math.random().toString(36).slice(2)}.sql.gz`);
  await fs.writeFile(file, content);
  return file;
}

async function insertRun(row: {
  id: string;
  status?: string;
  startTime?: Date;
  sourceSha256?: string | null;
  artifactPath?: string;
  mailboxPending?: boolean;
  uploadedAt?: Date | null;
}) {
  const start = row.startTime ?? new Date();
  await client.execute({
    sql: `INSERT INTO backup_history
      (id, config_id, start_time, status, artifact_path, artifact_sha256, source_sha256,
       mailbox_pending, artifact_uploaded_at)
      VALUES (?, 'cfg', ?, ?, ?, 'cipher-sha', ?, ?, ?)`,
    args: [
      row.id,
      Math.floor(start.getTime() / 1000),
      row.status ?? 'success',
      row.artifactPath ?? ARTIFACT_PATH,
      row.sourceSha256 ?? null,
      row.mailboxPending ? 1 : 0,
      row.uploadedAt === null ? null : Math.floor((row.uploadedAt ?? start).getTime() / 1000),
    ],
  });
}

function land(file: string, historyId: string, version?: string) {
  return landLocalFileArtifact({
    localFilePath: file,
    archiveName: ARCHIVE,
    destinationKind: 'peer',
    destinationPeer: peerRow(),
    peerPrefix: version ? `${PREFIX}/${version}` : PREFIX,
    clearStalePeerDeletes: true,
    unchangedSkip: { configId: 'cfg', historyId, encrypted: false, versioned: Boolean(version) },
  });
}

beforeEach(async () => {
  await client.execute('DELETE FROM backup_history');
  await client.execute('DELETE FROM peer_deletes');
});

afterAll(async () => {
  if (prevBackupStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prevBackupStorage;
  client.close();
  await fs.rm(tmp, { recursive: true, force: true });
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

describe('unchangedSkipEligible', () => {
  test('Bro/S3 without file retention (versioned or not), never instance archives', () => {
    expect(unchangedSkipEligible({ destinationKind: 'peer', sourceType: 'database' })).toBe(true);
    expect(unchangedSkipEligible({ destinationKind: 's3', sourceType: 'path' })).toBe(true);
    // Bro destinations always keep versions: they must be eligible.
    expect(
      unchangedSkipEligible({ destinationKind: 'peer', enableVersioning: true, sourceType: 'database' })
    ).toBe(true);
    expect(
      unchangedSkipEligible({ destinationKind: 's3', enableFileRetention: true, sourceType: 'database' })
    ).toBe(false);
    expect(unchangedSkipEligible({ destinationKind: 'local', sourceType: 'database' })).toBe(false);
    expect(unchangedSkipEligible({ destinationKind: 'server', sourceType: 'database' })).toBe(false);
    expect(
      unchangedSkipEligible({ destinationKind: 'peer', sourceType: 'lazybackup_instance' })
    ).toBe(false);
  });
});

describe('sameArtifactSlot', () => {
  const base = `peer://${PEER_ID}/backups/db`;
  test('non-versioned needs the exact path', () => {
    expect(sameArtifactSlot(`${base}/app.sql.gz`, `${base}/app.sql.gz`, false)).toBe(true);
    expect(
      sameArtifactSlot(`${base}/2026-11-30_03-00-00/app.sql.gz`, `${base}/2026-12-01_03-00-00/app.sql.gz`, false)
    ).toBe(false);
  });

  test('versioned matches the same file in another version folder', () => {
    expect(
      sameArtifactSlot(`${base}/2026-11-30_03-00-00/app.sql.gz`, `${base}/2026-12-01_03-00-00-2/app.sql.gz`, true)
    ).toBe(true);
  });

  test('versioned refuses another destination, file or non-version folder', () => {
    const next = `${base}/2026-12-01_03-00-00/app.sql.gz`;
    expect(sameArtifactSlot(`peer://${PEER_ID}/other/2026-11-30_03-00-00/app.sql.gz`, next, true)).toBe(false);
    expect(sameArtifactSlot(`peer://other_peer/backups/db/2026-11-30_03-00-00/app.sql.gz`, next, true)).toBe(false);
    expect(sameArtifactSlot(`${base}/2026-11-30_03-00-00/other.sql.gz`, next, true)).toBe(false);
    expect(sameArtifactSlot(`${base}/manual/app.sql.gz`, next, true)).toBe(false);
    expect(sameArtifactSlot(`${base}/app.sql.gz`, next, true)).toBe(false);
  });
});

describe('reusableFromPreviousRun', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const base = {
    id: 'prev',
    status: 'success',
    startTime: new Date('2026-11-30T12:00:00Z'),
    artifactPath: ARTIFACT_PATH,
    artifactSha256: 'cipher',
    sourceSha256: 'plain',
    artifactUploadedAt: new Date('2026-11-30T12:00:00Z'),
    mailboxPending: false,
    artifactRemoved: false,
    deliveryError: null,
  };
  const expected = { sourceSha256: 'plain', artifactPath: ARTIFACT_PATH, now };

  test('reuses a delivered success of the same object and content', () => {
    expect(reusableFromPreviousRun(base, expected)).toMatchObject({
      historyId: 'prev',
      artifactSha256: 'cipher',
    });
  });

  test('refuses on any mismatch or unsafe state', () => {
    const cases = [
      { status: 'failed' },
      { sourceSha256: 'other' },
      { sourceSha256: null },
      { artifactPath: `peer://${PEER_ID}/elsewhere` },
      { artifactSha256: null },
      { mailboxPending: true },
      { artifactRemoved: true },
      { deliveryError: 'quota' },
      { artifactUploadedAt: new Date(now.getTime() - UNCHANGED_SKIP_MAX_AGE_MS - 1000) },
    ];
    for (const change of cases) {
      expect(reusableFromPreviousRun({ ...base, ...change }, expected)).toBeNull();
    }
    expect(reusableFromPreviousRun(null, expected)).toBeNull();
  });
});

describe('landing to a Bro mailbox', () => {
  test('first run stages the object and records the source hash', async () => {
    const file = await writeSource('dump v1');
    const landed = await land(file, 'run-1');
    expect(landed.uploadSkipped).toBeUndefined();
    expect(landed.mailboxPending).toBe(true);
    expect(landed.sourceSha256).toBe(await sha256File(file));
    expect(await stagedObjectExists(PEER_ID, `${PREFIX}/${ARCHIVE}`)).toBe(true);
  });

  test('an unchanged archive after a delivered run skips staging', async () => {
    const file = await writeSource('dump same');
    const sha = await sha256File(file);
    await insertRun({ id: 'prev', sourceSha256: sha });
    // Simulate the friend having pulled + ACKed: staging is empty.
    await fs.rm(path.join(tmp, 'peer-staging'), { recursive: true, force: true }).catch(() => {});

    const landed = await land(file, 'run-2');
    expect(landed.uploadSkipped).toBe(true);
    expect(landed.mailboxPending).toBe(false);
    expect(landed.artifactPath).toBe(ARTIFACT_PATH);
    expect(landed.artifactSha256).toBe('cipher-sha');
    expect(landed.stdout).toContain('upload skipped');
  });

  test('changed content, a pending delivery or a newer failed run upload again', async () => {
    const file = await writeSource('dump changed');
    const sha = await sha256File(file);

    await insertRun({ id: 'old', sourceSha256: 'different' });
    expect((await land(file, 'run-a')).uploadSkipped).toBeUndefined();

    await client.execute('DELETE FROM backup_history');
    await insertRun({ id: 'pending', sourceSha256: sha, mailboxPending: true });
    expect((await land(file, 'run-b')).uploadSkipped).toBeUndefined();

    await client.execute('DELETE FROM backup_history');
    await insertRun({
      id: 'ok',
      sourceSha256: sha,
      startTime: new Date(Date.now() - 60_000),
    });
    await insertRun({ id: 'failed', status: 'failed', sourceSha256: null });
    expect((await land(file, 'run-c')).uploadSkipped).toBeUndefined();
  });

  test('a versioned Bro run reuses the previous version instead of staging a new one', async () => {
    const file = await writeSource('dump versioned');
    const sha = await sha256File(file);
    const previousPath = `peer://${PEER_ID}/${PREFIX}/2026-11-30_03-00-00/${ARCHIVE}`;
    await insertRun({ id: 'v-prev', sourceSha256: sha, artifactPath: previousPath });

    const landed = await land(file, 'run-v', '2026-12-01_03-00-00');
    expect(landed.uploadSkipped).toBe(true);
    expect(landed.artifactPath).toBe(previousPath);
    expect(
      await stagedObjectExists(PEER_ID, `${PREFIX}/2026-12-01_03-00-00/${ARCHIVE}`)
    ).toBe(false);

    // Changed content lands in the new version folder as usual.
    const changed = await writeSource('dump versioned v2');
    const fresh = await land(changed, 'run-v2', '2026-12-01_03-00-00');
    expect(fresh.uploadSkipped).toBeUndefined();
    expect(fresh.artifactPath).toBe(`peer://${PEER_ID}/${PREFIX}/2026-12-01_03-00-00/${ARCHIVE}`);
  });

  test('a stale upload is re-sent after the weekly limit', async () => {
    const file = await writeSource('dump weekly');
    const sha = await sha256File(file);
    await insertRun({
      id: 'stale',
      sourceSha256: sha,
      uploadedAt: new Date(Date.now() - UNCHANGED_SKIP_MAX_AGE_MS - 60_000),
    });
    expect((await land(file, 'run-w')).uploadSkipped).toBeUndefined();
  });
});

describe('landing to S3', () => {
  const location = (endpoint: string, bucket = 'test-bucket', profileId = 'p1') =>
    JSON.stringify({
      version: 1,
      sourceType: 'database',
      sourceKind: 'local',
      sourcePath: '/x',
      excludePatterns: [],
      destinationKind: 's3',
      destinationPath: PREFIX,
      destinationS3ProfileId: profileId,
      destinationS3Location: `${endpoint}|${bucket}`,
    });

  /** First run uploads, then `between` changes something before the same archive lands again. */
  async function secondRun(
    between: (ctx: { s3: ReturnType<typeof startFakeS3>; key: string }) => void | Promise<void>,
    snapshots?: (endpoint: string) => { previous: string | null; current: string | null }
  ) {
    await client.execute('DELETE FROM backup_history');
    const s3 = startFakeS3();
    try {
      const file = await writeSource('same dump');
      const endpoint = s3.profile.endpoint;
      const { previous, current } = snapshots?.(endpoint) ?? {
        previous: location(endpoint),
        current: location(endpoint),
      };
      const landS3 = (historyId: string) =>
        landLocalFileArtifact({
          localFilePath: file,
          archiveName: ARCHIVE,
          destinationKind: 's3',
          s3DestProfile: s3.profile,
          s3DestinationPrefix: PREFIX,
          unchangedSkip: { configId: 'cfg', historyId, encrypted: false },
        });
      const first = await landS3('s3-1');
      await insertRun({
        id: 's3-1',
        startTime: new Date(Date.now() - 60_000),
        sourceSha256: first.sourceSha256,
        artifactPath: first.artifactPath,
      });
      await insertRun({ id: 's3-2', status: 'running' });
      for (const [id, snapshot] of [['s3-1', previous], ['s3-2', current]] as const) {
        await client.execute({
          sql: 'UPDATE backup_history SET config_snapshot = ?, artifact_size = ? WHERE id = ?',
          args: [snapshot, first.size, id],
        });
      }
      const key = `${PREFIX}/${ARCHIVE}`;
      await between({ s3, key });
      const second = await landS3('s3-2');
      return { skipped: second.uploadSkipped === true, stored: s3.objects.get(key)?.toString() };
    } finally {
      await s3.stop();
    }
  }

  test('skips while the object is still there', async () => {
    expect(await secondRun(() => {})).toEqual({ skipped: true, stored: 'same dump' });
  });

  test('uploads again when the object is gone or has another size', async () => {
    expect(await secondRun(({ s3, key }) => void s3.objects.delete(key))).toEqual({
      skipped: false,
      stored: 'same dump',
    });
    expect(
      await secondRun(({ s3, key }) => void s3.objects.set(key, Buffer.from('short')))
    ).toEqual({ skipped: false, stored: 'same dump' });
  });

  test('uploads again when the profile, endpoint or bucket changed, or was not recorded', async () => {
    const others = [
      (e: string) => location(e, 'test-bucket', 'p2'),
      () => location('https://old-provider.example'),
      (e: string) => location(e, 'other-bucket'),
      () => null,
    ];
    for (const previous of others) {
      const result = await secondRun(
        () => {},
        (endpoint) => ({ previous: previous(endpoint), current: location(endpoint) })
      );
      expect(result.skipped).toBe(false);
    }
  });
});

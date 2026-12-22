import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-runs-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;

const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
const { landChunkedArtifact, createLocalChunkStore, chunkManifestName } = await import(
  '@/lib/dedup'
);
const {
  INTERRUPTED_VERIFY_MESSAGE,
  RepairNotAvailableError,
  DedupVerifyUnsupportedError,
  VerifyAlreadyRunningError,
  VerifyBackupRunningError,
  activeVerifyJobCount,
  cancelVerifyRun,
  getBackupVerifySummary,
  getVerifyRunView,
  markInterruptedVerifyRuns,
  resetVerifyJobsForTests,
  startRepairJob,
  startVerifyJob,
  triggerAfterRunVerify,
} = await import('./verify-runs');
const {
  BackupRunningForRepairError,
  RestoreRunningForRepairError,
  StoreRepairRunningError,
  assertCanStartBackup,
  beginRestore,
  beginStoreRepair,
  isBackupStartConflictError,
  resetRestoreLocksForTests,
} = await import('./concurrent-run');
const { parseArtifactDamage } = await import('./artifact-damage');

const { backupConfigs, backupHistory, verifyRuns } = schema;

beforeAll(async () => {
  await runMigration();
  // Idempotent re-run keeps the verify tables/indexes usable.
  await runMigration();
});

beforeEach(async () => {
  await testDb.delete(verifyRuns);
  await testDb.delete(backupHistory);
  await testDb.delete(backupConfigs);
  resetVerifyJobsForTests();
  resetRestoreLocksForTests();
});

afterEach(() => {
  resetVerifyJobsForTests();
  resetRestoreLocksForTests();
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(root, { recursive: true, force: true });
});

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 8000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function insertConfig(
  overrides: Partial<typeof backupConfigs.$inferInsert> = {}
): Promise<string> {
  const id = overrides.id ?? nextId('cfg');
  const destinationDir =
    overrides.destinationPath ??
    (await fs.mkdtemp(path.join(root, 'dest-')));
  await testDb.insert(backupConfigs).values({
    id,
    name: `Verify ${id}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(root, 'source'),
    destinationKind: 'local',
    destinationPath: destinationDir,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
    ...overrides,
  });
  return id;
}

async function seedHealthyStore(
  configId: string,
  options: { archiveName?: string; destinationDir?: string; data?: string } = {}
) {
  const config = await testDb.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
  });
  const destinationDir = options.destinationDir ?? config!.destinationPath;
  const archiveName = options.archiveName ?? 'db.sql.gz';
  const store = createLocalChunkStore({ baseDir: destinationDir });
  const sourceFile = path.join(
    root,
    `${configId}-${archiveName}-${Math.random().toString(36).slice(2)}.gz`
  );
  await fs.writeFile(
    sourceFile,
    gzipSync(Buffer.from(options.data ?? 'verify job test payload '.repeat(20_000)))
  );
  const landed = await landChunkedArtifact({
    localFilePath: sourceFile,
    archiveName,
    store,
    manifestRelPath: chunkManifestName(archiveName),
    encryption: null,
  });
  const historyId = nextId('hist');
  await testDb.insert(backupHistory).values({
    id: historyId,
    configId,
    startTime: new Date(Date.now() - 60_000),
    endTime: new Date(Date.now() - 30_000),
    status: 'success',
    artifactPath: path.join(destinationDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
    configSnapshot: JSON.stringify({ enableDedup: true }),
  });
  return { store, destinationDir, historyId, archiveName, landed };
}

async function startQuick(configId: string, triggeredBy = 'session') {
  const config = await testDb.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
  });
  return startVerifyJob({
    config: config as never,
    readData: false,
    triggeredBy,
    manual: triggeredBy !== 'schedule' && triggeredBy !== 'after-run',
  });
}

describe('verify job lifecycle', () => {
  test('finishes ok, stores the parsed result, and exposes the summary', async () => {
    const configId = await insertConfig();
    await seedHealthyStore(configId);
    const job = await startQuick(configId);
    const view = await job.done;
    expect(view.status).toBe('ok');
    expect(view.result).not.toBeNull();
    expect((view.result as { ok: boolean }).ok).toBe(true);
    expect((view.result as { readData: boolean }).readData).toBe(false);
    expect((view.result as { damage: { packs: string[] } }).damage.packs).toEqual([]);
    expect(view.endTime).not.toBeNull();
    expect(view.logOutput).toContain('Verification finished: OK');

    const deep = await startVerifyJob({
      config: (await testDb.query.backupConfigs.findFirst({
        where: eq(backupConfigs.id, configId),
      })) as never,
      readData: true,
      triggeredBy: 'session',
      manual: true,
    });
    const deepView = await deep.done;
    expect(deepView.status).toBe('ok');
    expect(deepView.readData).toBe(true);

    const summary = await getBackupVerifySummary(configId);
    expect(summary.runs).toHaveLength(2);
    expect(summary.running).toBeNull();
    expect(summary.lastOk).toBeTruthy();
    expect(summary.lastDeepOk).toBeTruthy();
    const first = summary.runs[0] as Record<string, unknown>;
    expect('logOutput' in first).toBe(false);
    const damage = (first.result as { damage: { packs: unknown[]; indexes: unknown[]; manifests: unknown[] } }).damage;
    expect(damage.packs).toEqual([]);
    expect(damage.indexes).toEqual([]);
    expect(damage.manifests).toEqual([]);
  });

  test('refuses configs without dedup and peer destinations with no friend row (400)', async () => {
    const plainId = await insertConfig({ enableDedup: false });
    const plainJob = await startQuick(plainId).catch((error: unknown) => error);
    expect(plainJob).toBeInstanceOf(DedupVerifyUnsupportedError);
    expect((plainJob as InstanceType<typeof DedupVerifyUnsupportedError>).status).toBe(400);

    const peerId = await insertConfig({
      destinationKind: 'peer',
      destinationPeerId: 'peer-x',
    });
    const peerJob = await startQuick(peerId).catch((error: unknown) => error);
    expect(peerJob).toBeInstanceOf(DedupVerifyUnsupportedError);
    expect((peerJob as Error).message).toMatch(/Bro Space peer destination is missing/i);
    expect(activeVerifyJobCount()).toBe(0);
  });

  test('problems + artifact_damage sync (quick checks re-read packs known to be damaged)', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const packs = await seeded.store.listPacks();
    const pack = packs[0]!;
    const packPath = path.join(
      seeded.destinationDir,
      '.lazybackup-chunks',
      'packs',
      `${pack.name}.pack`
    );
    const original = await fs.readFile(packPath);
    const damaged = Buffer.from(original);
    damaged[Math.floor(damaged.length / 2)] = damaged[Math.floor(damaged.length / 2)]! ^ 0x01;
    await fs.writeFile(packPath, damaged);

    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const deep = await startVerifyJob({
      config: config as never,
      readData: true,
      triggeredBy: 'session',
      manual: true,
    });
    const deepView = await deep.done;
    expect(deepView.status).toBe('problems');
    const deepResult = deepView.result as {
      ok: boolean;
      damage: { packs: string[]; manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }> };
    };
    expect(deepResult.ok).toBe(false);
    expect(deepResult.damage.packs).toContain(pack.name);

    const historyRow = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    const damage = parseArtifactDamage(historyRow?.artifactDamage);
    expect(damage).not.toBeNull();
    expect(damage?.verifyRunId).toBe(deep.id);
    expect((damage?.missingChunks ?? 0) + (damage?.damagedChunks ?? 0)).toBeGreaterThan(0);

    // The corrupt pack keeps its size, so listings look fine: a quick check
    // still reports it and keeps it repairable.
    const quick = await startQuick(configId);
    const quickView = await quick.done;
    expect(quickView.status).toBe('problems');
    expect(quickView.readData).toBe(false);
    expect((quickView.result as typeof deepResult).damage.packs).toEqual([pack.name]);
    let row = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(parseArtifactDamage(row?.artifactDamage)?.damagedChunks).toBeGreaterThan(0);

    // Once those bytes read back healthy, a quick check clears the marker.
    await fs.writeFile(packPath, original);
    const healed = await startQuick(configId);
    expect((await healed.done).status).toBe('ok');
    row = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(row?.artifactDamage).toBeNull();

    // Quick verify may clear a stored damage that has no damaged chunks.
    await testDb
      .update(backupHistory)
      .set({
        artifactDamage: JSON.stringify({
          missingChunks: 1,
          damagedChunks: 0,
          verifyRunId: 'old-missing',
          detectedAt: new Date().toISOString(),
        }),
      })
      .where(eq(backupHistory.id, seeded.historyId));
    const quickClear = await startQuick(configId);
    expect((await quickClear.done).status).toBe('ok');
    row = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(row?.artifactDamage).toBeNull();
  });

  test('a failed check (destination down) is failed, not problems, and leaves damage untouched', async () => {
    const destinationDir = await fs.mkdtemp(path.join(root, 'dest-fail-'));
    const badPath = path.join(root, 'not-a-directory.file');
    await fs.writeFile(badPath, 'x');
    const configId = await insertConfig({ destinationPath: badPath });
    const marker = JSON.stringify({
      missingChunks: 3,
      damagedChunks: 1,
      verifyRunId: 'previous',
      detectedAt: new Date().toISOString(),
    });
    const historyId = nextId('hist');
    await testDb.insert(backupHistory).values({
      id: historyId,
      configId,
      startTime: new Date(),
      endTime: new Date(),
      status: 'success',
      artifactPath: path.join(badPath, 'db.sql.gz.chunks.json'),
      artifactSha256: 'a'.repeat(64),
      configSnapshot: JSON.stringify({ enableDedup: true }),
      artifactDamage: marker,
    });
    void destinationDir;

    const job = await startQuick(configId);
    const view = await job.done;
    expect(view.status).toBe('failed');
    expect(view.result).toBeNull();
    expect(view.errorMessage).toBeTruthy();
    expect(view.endTime).not.toBeNull();
    const row = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, historyId),
    });
    expect(row?.artifactDamage).toBe(marker);
  });

  test('manual start refuses (409) while a backup is running; schedule waits and can be cancelled', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const runningId = nextId('hist-run');
    await testDb.insert(backupHistory).values({
      id: runningId,
      configId,
      startTime: new Date(),
      status: 'running',
    });
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const manual = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'session',
      manual: true,
    }).catch((error: unknown) => error);
    expect(manual).toBeInstanceOf(VerifyBackupRunningError);
    expect((manual as InstanceType<typeof VerifyBackupRunningError>).status).toBe(409);
    expect(activeVerifyJobCount()).toBe(0);

    // Missing manifest => transient-shaped error; the running backup makes the
    // job wait until it finishes.
    const manifestPath = path.join(seeded.destinationDir, 'db.sql.gz.chunks.json');
    const manifestBytes = await fs.readFile(manifestPath);
    await fs.unlink(manifestPath);

    const job = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'schedule',
      manual: false,
    });
    const second = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'schedule',
      manual: false,
    }).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(VerifyAlreadyRunningError);
    expect((second as InstanceType<typeof VerifyAlreadyRunningError>).status).toBe(409);

    await waitFor(async () => getVerifyRunView(job.id));
    expect(cancelVerifyRun(job.id)).toBe(true);
    const view = await job.done;
    expect(view.status).toBe('failed');
    expect(view.errorMessage).toBe('Cancelled by user');
    expect(activeVerifyJobCount()).toBe(0);

    // The manifest came back with the backup finishing: a fresh job runs and
    // succeeds (proves the lock was released and manifest restored cleanly).
    await fs.writeFile(manifestPath, manifestBytes);
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, runningId));
    const again = await startQuick(configId);
    const againView = await again.done;
    expect(againView.status).toBe('ok');
  });

  test('marks interrupted running rows failed and never touches waiting rows', async () => {
    const configId = await insertConfig();
    await testDb.insert(verifyRuns).values([
      {
        id: 'run-interrupted',
        configId,
        kind: 'verify',
        readData: false,
        startTime: new Date(),
        status: 'running',
      },
      {
        id: 'run-waiting',
        configId,
        kind: 'verify',
        readData: false,
        startTime: new Date(),
        status: 'waiting',
      },
    ]);
    const count = await markInterruptedVerifyRuns();
    expect(count).toBe(1);
    const interrupted = await testDb.query.verifyRuns.findFirst({
      where: eq(verifyRuns.id, 'run-interrupted'),
    });
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.errorMessage).toBe(INTERRUPTED_VERIFY_MESSAGE);
    expect(interrupted?.endTime).not.toBeNull();
    const waiting = await testDb.query.verifyRuns.findFirst({
      where: eq(verifyRuns.id, 'run-waiting'),
    });
    expect(waiting?.status).toBe('waiting');
  });

  test('a failed row insert never leaves the single-flight lock taken', async () => {
    const configId = await insertConfig();
    await seedHealthyStore(configId);
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const originalInsert = testDb.insert.bind(testDb);
    let failOnce = true;
    (testDb as unknown as { insert: typeof testDb.insert }).insert = ((...args: unknown[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('disk full');
      }
      return (originalInsert as (...a: unknown[]) => unknown)(...args);
    }) as typeof testDb.insert;
    try {
      const job = await startVerifyJob({
        config: config as never,
        readData: false,
        triggeredBy: 'session',
        manual: true,
      });
      const view = await job.done;
      expect(view.status).toBe('ok');
      expect(activeVerifyJobCount()).toBe(0);
    } finally {
      (testDb as unknown as { insert: typeof testDb.insert }).insert = originalInsert;
    }
    const next = await startQuick(configId);
    expect((await next.done).status).toBe('ok');
  });
});

describe('verify concurrency with backups', () => {
  test('waits for the backup to finish and redoes the metadata pass', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const manifestPath = path.join(seeded.destinationDir, 'db.sql.gz.chunks.json');
    const manifestBytes = await fs.readFile(manifestPath);
    await fs.unlink(manifestPath);

    const backupId = nextId('hist-backup');
    await testDb.insert(backupHistory).values({
      id: backupId,
      configId,
      startTime: new Date(),
      status: 'running',
    });
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const job = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'schedule',
      manual: false,
    });
    // Let the first attempt fail with manifest-missing and enter the wait.
    await waitFor(async () => {
      const view = await getVerifyRunView(job.id);
      return view?.livePhase === 'waiting for backup' ? view : null;
    });
    await fs.writeFile(manifestPath, manifestBytes);
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, backupId));
    const view = await job.done;
    expect(view.status).toBe('ok');
    expect(view.logOutput).toMatch(/waiting for it to finish and redoing/i);
  });

  test('a deep check overlapped by a backup still reports real damage', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const manifestPath = path.join(seeded.destinationDir, 'db.sql.gz.chunks.json');
    await fs.unlink(manifestPath);
    const backupId = nextId('hist-backup');
    await testDb.insert(backupHistory).values({
      id: backupId,
      configId,
      startTime: new Date(Date.now() - 5_000),
      status: 'running',
    });
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const job = await startVerifyJob({
      config: config as never,
      readData: true,
      triggeredBy: 'schedule',
      manual: false,
    });
    await waitFor(async () => {
      const view = await getVerifyRunView(job.id);
      return view?.livePhase === 'waiting for backup' ? view : null;
    });
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, backupId));
    const view = await job.done;
    expect(view.status).toBe('problems');
    expect((view.result as { readData: boolean }).readData).toBe(true);
  });

  test('a short backup in the same second does not hide real damage', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    await fs.unlink(path.join(seeded.destinationDir, 'db.sql.gz.chunks.json'));
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    await Bun.sleep(1000 - (Date.now() % 1000));
    await testDb.insert(backupHistory).values({
      id: nextId('hist-short'),
      configId,
      startTime: new Date(),
      status: 'success',
      endTime: new Date(),
    });
    const job = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'after-run',
      manual: false,
    });
    const view = await job.done;
    expect(view.errorMessage).toBeNull();
    expect(view.status).toBe('problems');
  });

  test('fails with "the backup kept running" after 3 attempts', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const manifestPath = path.join(seeded.destinationDir, 'db.sql.gz.chunks.json');
    await fs.unlink(manifestPath);
    // A run that "started during the job" (future-start row, not running):
    // every attempt sees backup activity and a manifest-missing error.
    await testDb.insert(backupHistory).values({
      id: nextId('hist-started'),
      configId,
      startTime: new Date(Date.now() + 60_000),
      status: 'success',
      endTime: new Date(Date.now() + 61_000),
    });
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const job = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'schedule',
      manual: false,
    });
    const view = await job.done;
    expect(view.status).toBe('failed');
    expect(view.errorMessage).toMatch(/kept running/i);
  });
});

describe('repair jobs and exclusivity', () => {
  test('repair reservations are exclusive with backups and restores in both directions', async () => {
    const configId = await insertConfig();
    const releaseRepair = await beginStoreRepair(configId);
    try {
      await expect(assertCanStartBackup(configId)).rejects.toBeInstanceOf(
        StoreRepairRunningError
      );
      const startConflict = await assertCanStartBackup(configId).catch((error) => error);
      expect(isBackupStartConflictError(startConflict)).toBe(true);
      const restoreConflict = await beginRestore({
        historyId: nextId('restore'),
        configId,
      }).catch((error: unknown) => error);
      expect(restoreConflict).toBeInstanceOf(StoreRepairRunningError);
      expect((restoreConflict as InstanceType<typeof StoreRepairRunningError>).statusCode).toBe(409);
    } finally {
      releaseRepair();
    }
    await expect(assertCanStartBackup(configId)).resolves.toBeUndefined();
    const releaseRestore = await beginRestore({ historyId: nextId('restore'), configId });
    releaseRestore();

    // Running backup blocks repair and leaves no stale reservation.
    const runningId = nextId('hist-run');
    await testDb.insert(backupHistory).values({
      id: runningId,
      configId,
      startTime: new Date(),
      status: 'running',
    });
    await expect(beginStoreRepair(configId)).rejects.toBeInstanceOf(
      BackupRunningForRepairError
    );
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, runningId));

    // Running restore blocks repair.
    const restoreRelease = await beginRestore({ historyId: nextId('restore2'), configId });
    await expect(beginStoreRepair(configId)).rejects.toBeInstanceOf(
      RestoreRunningForRepairError
    );
    restoreRelease();

    // Running linked copy of this config blocks repair.
    const copyId = await insertConfig({ copyOfConfigId: configId });
    const copyRunId = nextId('hist-copy');
    await testDb.insert(backupHistory).values({
      id: copyRunId,
      configId: copyId,
      startTime: new Date(),
      status: 'running',
    });
    await expect(beginStoreRepair(configId)).rejects.toBeInstanceOf(
      BackupRunningForRepairError
    );
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, copyRunId));

    const release = await beginStoreRepair(configId);
    release();
  });

  test('refuses repair without damage (409) and repairs a damaged store', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });

    const noVerify = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    }).catch((error: unknown) => error);
    expect(noVerify).toBeInstanceOf(RepairNotAvailableError);
    expect((noVerify as InstanceType<typeof RepairNotAvailableError>).status).toBe(409);

    const okVerify = await startQuick(configId);
    await okVerify.done;
    const noDamage = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    }).catch((error: unknown) => error);
    expect(noDamage).toBeInstanceOf(RepairNotAvailableError);

    // Corrupt a pack and run a deep verify so there is repairable damage.
    const packs = await seeded.store.listPacks();
    const pack = packs[0]!;
    const packPath = path.join(
      seeded.destinationDir,
      '.lazybackup-chunks',
      'packs',
      `${pack.name}.pack`
    );
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0x01;
    await fs.writeFile(packPath, bytes);
    const deep = await startVerifyJob({
      config: config as never,
      readData: true,
      triggeredBy: 'session',
      manual: true,
    });
    expect((await deep.done).status).toBe('problems');

    // A running backup blocks the actual repair job.
    const runningId = nextId('hist-run');
    await testDb.insert(backupHistory).values({
      id: runningId,
      configId,
      startTime: new Date(),
      status: 'running',
    });
    const blocked = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    }).catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(BackupRunningForRepairError);
    await testDb
      .update(backupHistory)
      .set({ status: 'success', endTime: new Date() })
      .where(eq(backupHistory.id, runningId));
    await expect(assertCanStartBackup(configId)).resolves.toBeUndefined();

    const repairJob = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.kind).toBe('repair');
    expect(['ok', 'problems']).toContain(repairView.status);
    const payload = repairView.result as {
      repair: { checkedPacks: number; retiredPacks: string[] };
      verify: { ok: boolean; damage: { manifests: unknown[] } };
    };
    expect(payload.repair.checkedPacks).toBeGreaterThanOrEqual(1);
    expect(payload.repair.retiredPacks).toContain(pack.name);
    expect(payload.verify).toBeDefined();
    expect(repairView.status).toBe(payload.verify.ok ? 'ok' : 'problems');
    expect(activeVerifyJobCount()).toBe(0);

    const row = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    // Follow-up verify reports remaining missing/damaged chunks when data was
    // lost; artifact_damage stays in sync with the repair run id.
    if (payload.verify.damage.manifests.length > 0) {
      const damage = parseArtifactDamage(row?.artifactDamage);
      expect(damage?.verifyRunId).toBe(repairJob.id);
    }
  });
});

describe('latestKnownDamage after a repair', () => {
  test('uses the verify result of a repair OK instead of an older damaged verify', async () => {
    const configId = await insertConfig();
    await seedHealthyStore(configId);
    const config = await testDb.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
    });
    const packId = 'a'.repeat(64);
    await testDb.insert(verifyRuns).values({
      id: nextId('verify-old'),
      configId,
      kind: 'verify',
      readData: true,
      startTime: new Date(Date.now() - 120_000),
      endTime: new Date(Date.now() - 120_000),
      status: 'problems',
      result: JSON.stringify({
        ok: false,
        readData: true,
        issues: [
          {
            severity: 'error',
            code: 'pack-corrupt',
            message: 'pack is corrupt',
            object: packId,
          },
        ],
        errorCount: 1,
        warningCount: 0,
        damage: {
          packs: [packId],
          indexes: [],
          manifests: [],
          truncated: false,
        },
      }),
    });
    await testDb.insert(verifyRuns).values({
      id: nextId('repair-ok'),
      configId,
      kind: 'repair',
      readData: false,
      startTime: new Date(Date.now() - 60_000),
      endTime: new Date(Date.now() - 60_000),
      status: 'ok',
      result: JSON.stringify({
        repair: { checkedPacks: 1 },
        verify: {
          ok: true,
          readData: false,
          issues: [],
          errorCount: 0,
          warningCount: 0,
          damage: { packs: [], indexes: [], manifests: [], truncated: false },
        },
      }),
    });
    const error = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RepairNotAvailableError);
  });
});

describe('after-run verification trigger', () => {
  test('starts a quick verify only when rows are damaged and clears them once healed', async () => {
    const configId = await insertConfig();
    const seeded = await seedHealthyStore(configId);
    expect(await triggerAfterRunVerify(configId)).toBeNull();

    await testDb
      .update(backupHistory)
      .set({
        artifactDamage: JSON.stringify({
          missingChunks: 1,
          damagedChunks: 0,
          verifyRunId: 'old',
          detectedAt: new Date().toISOString(),
        }),
      })
      .where(eq(backupHistory.id, seeded.historyId));

    const verifyId = await triggerAfterRunVerify(configId);
    expect(verifyId).toBeTruthy();
    const view = await waitFor(async () => {
      const row = await getVerifyRunView(verifyId!);
      return row && row.status !== 'running' ? row : null;
    });
    expect(view.status).toBe('ok');
    expect(view.triggeredBy).toBe('after-run');
    const historyRow = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(historyRow?.artifactDamage).toBeNull();
  });
});

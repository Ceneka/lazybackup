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
import { eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restore-test-job-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const realAuth = { ...(await import('@/lib/auth')) };
type AuthMode = 'session' | 'read_only' | 'none';
let authMode: AuthMode = 'session';
function authResolution() {
  if (authMode === 'none') return { authorized: false, via: 'none' as const };
  if (authMode === 'read_only') {
    return {
      authorized: true,
      via: 'bearer' as const,
      apiToken: { id: 'tok-read', name: 'reader', permissions: ['read_only'] },
    };
  }
  return { authorized: true, via: 'session' as const };
}
mock.module('@/lib/auth', () => ({
  ...realAuth,
  resolvePermissionAuth: async () => authResolution(),
  isAuthorized: async () => authMode !== 'none',
}));

const { runMigration } = await import('@/lib/db/migrate');
const {
  VerifyAlreadyRunningError,
  VerifyJobError,
  cancelVerifyRun,
  getBackupRestoreTestSummary,
  getBackupVerifySummary,
  getVerifyRunView,
  resetVerifyJobsForTests,
  startRestoreTestJob,
  startVerifyJob,
} = await import('@/lib/backup/verify-runs');
const {
  assertCanStartBackup,
  beginRestoreTest,
  beginStoreRepair,
  isRestoreTestActive,
  resetRestoreLocksForTests,
} = await import('@/lib/backup/concurrent-run');
const { GET: getRestoreTest, POST: postRestoreTest } = await import(
  '@/app/api/backups/[id]/restore-test/route'
);
const { GET: getVerification } = await import('@/app/api/verifications/[id]/route');
const { NextRequest } = await import('next/server');
const { backupConfigs, backupHistory, verifyRuns } = schema;

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  authMode = 'session';
  resetVerifyJobsForTests();
  resetRestoreLocksForTests();
  await testDb.delete(verifyRuns);
  await testDb.delete(backupHistory);
  await testDb.delete(backupConfigs);
  await testDb.delete(schema.peers);
});

afterEach(() => {
  resetVerifyJobsForTests();
  resetRestoreLocksForTests();
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  mock.module('@/lib/auth', () => realAuth);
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

async function seedPathBackup(
  overrides: Partial<typeof backupConfigs.$inferInsert> = {}
): Promise<{ configId: string; historyId: string; treeDir: string }> {
  const configId = overrides.id ?? nextId('cfg');
  const destDir = await fs.mkdtemp(path.join(root, 'dest-'));
  const treeDir = path.join(destDir, 'tree');
  await fs.mkdir(path.join(treeDir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(treeDir, 'a.txt'), 'hello');
  await fs.writeFile(path.join(treeDir, 'sub', 'b.txt'), 'world!');
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `Restore test ${configId}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(root, 'source'),
    destinationKind: 'local',
    destinationPath: destDir,
    schedule: '0 2 * * *',
    enabled: true,
    ...overrides,
  });
  const historyId = nextId('hist');
  await testDb.insert(backupHistory).values({
    id: historyId,
    configId,
    startTime: new Date(Date.now() - 60_000),
    endTime: new Date(Date.now() - 30_000),
    status: 'success',
    artifactPath: treeDir,
    // entries: 2 files + 1 dir = 3, bytes = 11
    fileCount: 3,
    totalSize: 11,
  });
  return { configId, historyId, treeDir };
}

const sessionCtx = { canRemoteExec: true, canWrite: true, via: 'session' as const };

describe('restore test jobs', () => {
  test('runs a path-tree restore test, keeps verify summary separate, and exposes summaries', async () => {
    const { configId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = await loadVerifyConfig(configId);
    expect(config).not.toBeNull();
    const job = await startRestoreTestJob({
      config: config!,
      triggeredBy: 'session',
    });
    const row = await job.done;
    expect(row.kind).toBe('restore_test');
    expect(row.status).toBe('ok');
    expect(row.errorMessage).toBeNull();
    const result = row.result as { kind: string; ok: boolean; summary: string; historyId: string };
    expect(result.kind).toBe('restore_test');
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('Path tree check');
    expect(result.historyId).toBeTruthy();
    expect(row.logOutput).toContain('Starting restore test');

    const verifySummary = await getBackupVerifySummary(configId);
    expect(verifySummary.runs).toHaveLength(0);
    expect(verifySummary.running).toBeNull();
    expect(verifySummary.lastOk).toBeNull();

    const restoreSummary = await getBackupRestoreTestSummary(configId);
    expect(restoreSummary.runs).toHaveLength(1);
    expect(restoreSummary.runs[0]?.id).toBe(job.id);
    expect(restoreSummary.lastSuccess).toBeTruthy();
    expect(restoreSummary.running).toBeNull();
  });

  test('rejects lazybackup_instance with a clear 400 and refuses a second concurrent job', async () => {
    const { configId } = await seedPathBackup({ sourceType: 'lazybackup_instance' });
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    await expect(
      startRestoreTestJob({ config, triggeredBy: 'session' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      startRestoreTestJob({ config, triggeredBy: 'session' })
    ).rejects.toBeInstanceOf(VerifyJobError);
  });

  test('a running restore test blocks repair and a second test, but not a backup start', async () => {
    const { configId } = await seedPathBackup();
    const release = await beginRestoreTest(configId, 'test-lock');
    expect(isRestoreTestActive(configId)).toBe(true);
    await expect(beginStoreRepair(configId, 'repair-1')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(beginRestoreTest(configId, 'test-lock-2')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(assertCanStartBackup(configId)).resolves.toBeUndefined();

    release();
    expect(isRestoreTestActive(configId)).toBe(false);
    await expect(beginStoreRepair(configId, 'repair-2')).resolves.toBeTypeOf('function');
  });

  test('cancel interrupts a running test and records a cancelled failed result', async () => {
    const { configId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const job = await startRestoreTestJob({
      config,
      triggeredBy: 'session',
      run: async (options) => {
        await new Promise<void>((_, reject) => {
          options.signal.addEventListener(
            'abort',
            () => reject(options.signal.reason ?? new Error('aborted')),
            { once: true }
          );
        });
        throw new Error('unreachable');
      },
    });
    expect(cancelVerifyRun(job.id)).toBe(true);
    const row = await job.done;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('Cancelled by user');
    const result = row.result as { cancelled?: boolean; ok?: boolean };
    expect(result.cancelled).toBe(true);
    expect(result.ok).toBe(false);
  });

  test('times out a restore test as unavailable, not failed and not user-cancelled', async () => {
    const { configId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const job = await startRestoreTestJob({
      config,
      triggeredBy: 'session',
      timeoutMs: 30,
      run: async (options) => {
        await new Promise<void>((_, reject) => {
          options.signal.addEventListener(
            'abort',
            () => reject(options.signal.reason ?? new Error('aborted')),
            { once: true }
          );
        });
        throw new Error('unreachable');
      },
    });
    const row = await job.done;
    expect(row.status).toBe('unavailable');
    expect(row.errorMessage).toContain('time limit');
    const result = row.result as {
      cancelled?: boolean;
      status?: string;
      unavailableReason?: string;
    };
    expect(result.cancelled).toBeUndefined();
    expect(result.status).toBe('unavailable');
    expect(result.unavailableReason).toContain('time limit');
  });

  test('a failure while a backup of the config was active is unavailable and keeps the original error', async () => {
    const { configId, historyId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const job = await startRestoreTestJob({
      config,
      historyId,
      triggeredBy: 'session',
      run: async () => {
        await testDb.insert(backupHistory).values({
          id: nextId('backup-during-test'),
          configId,
          startTime: new Date(),
          status: 'running',
        });
        throw new Error('original load error');
      },
    });
    const row = await job.done;
    expect(row.status).toBe('unavailable');
    expect(row.errorMessage).toContain('The backup changed while it was being tested');
    const result = row.result as {
      status?: string;
      unavailableReason?: string;
      details?: { reason?: string; originalError?: string };
    };
    expect(result.status).toBe('unavailable');
    expect(result.unavailableReason).toContain('it will be tested again');
    expect(result.details?.reason).toBe('backup-changed');
    expect(result.details?.originalError).toBe('original load error');
    expect(row.logOutput).toContain('Restore test failed: original load error');
    expect(row.logOutput).toContain('The backup changed while it was being tested');
  });

  test('a failure after the tested run was removed by retention is unavailable', async () => {
    const { configId, historyId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const job = await startRestoreTestJob({
      config,
      historyId,
      triggeredBy: 'session',
      run: async () => {
        await testDb
          .update(backupHistory)
          .set({ artifactRemoved: true, artifactRemovedReason: 'retention' })
          .where(eq(backupHistory.id, historyId));
        throw new Error('artifact vanished');
      },
    });
    const row = await job.done;
    expect(row.status).toBe('unavailable');
    expect(row.errorMessage).toContain('The backup changed while it was being tested');
    expect(row.logOutput).toContain('Restore test failed: artifact vanished');
  });

  test('a real load failure without backup activity stays failed; no-space is unavailable', async () => {
    const { configId, historyId } = await seedPathBackup();
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const failed = await startRestoreTestJob({
      config,
      historyId,
      triggeredBy: 'session',
      run: async () => {
        throw new Error('ERROR: syntax error at or near "BOGUS"');
      },
    });
    const failedRow = await failed.done;
    expect(failedRow.status).toBe('failed');
    expect(failedRow.errorMessage).toContain('syntax error');
    expect(failedRow.logOutput).toContain('Restore test failed: ERROR: syntax error');

    const noSpace = await startRestoreTestJob({
      config,
      historyId,
      triggeredBy: 'session',
      run: async () => {
        throw new Error('write failed: No space left on device');
      },
    });
    const noSpaceRow = await noSpace.done;
    expect(noSpaceRow.status).toBe('unavailable');
    expect(noSpaceRow.errorMessage).toContain('ran out of disk space');
  });

  test('a peer destination records unavailable, not failed', async () => {
    const peerId = nextId('peer');
    await testDb.insert(schema.peers).values({
      id: peerId,
      name: 'Friend',
      status: 'active',
      transport: 'mailbox',
      remoteBaseUrl: 'https://friend.example',
      inboundTokenHash: 'a'.repeat(64),
      inboundTokenPrefix: 'lb_in',
      quotaBytes: 10_000_000,
    });
    const { configId } = await seedPathBackup({
      destinationKind: 'peer',
      destinationPeerId: peerId,
      destinationPath: 'backups/x',
    });
    // history artifactPath needs to be peer:// path; seed helper used treeDir
    const hist = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.configId, configId),
    });
    await testDb
      .update(backupHistory)
      .set({ artifactPath: `peer://${peerId}/backups/x/run.tar.gz` })
      .where(eq(backupHistory.id, hist!.id));
    const { loadVerifyConfig } = await import('@/lib/backup/verify-runs');
    const config = (await loadVerifyConfig(configId))!;
    const job = await startRestoreTestJob({ config, triggeredBy: 'session' });
    const row = await job.done;
    expect(row.status).toBe('unavailable');
    expect(row.errorMessage).toContain('Bro Space peer');
    const result = row.result as { status?: string; unavailableReason?: string };
    expect(result.status).toBe('unavailable');
    expect(result.unavailableReason).toContain('Bro Space peer');
    await testDb.delete(schema.peers).where(eq(schema.peers.id, peerId));
  });

  test('API route: read_only is 403, session starts and GET returns summary, /api/verifications/:id has the row', async () => {
    const { configId } = await seedPathBackup();
    authMode = 'read_only';
    const denied = await postRestoreTest(
      new NextRequest(`http://localhost/api/backups/${configId}/restore-test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(denied.status).toBe(403);

    authMode = 'session';
    const started = await postRestoreTest(
      new NextRequest(`http://localhost/api/backups/${configId}/restore-test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wait: true }),
      }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as {
      id: string;
      kind: string;
      status: string;
    };
    expect(startedBody.kind).toBe('restore_test');
    expect(startedBody.status).toBe('ok');

    const detail = await getVerification(
      new NextRequest(`http://localhost/api/verifications/${startedBody.id}`),
      { params: Promise.resolve({ id: startedBody.id }) }
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { kind: string; result: { summary: string } };
    expect(detailBody.kind).toBe('restore_test');
    expect(detailBody.result.summary).toContain('Path tree check');

    const listed = await getRestoreTest(
      new NextRequest(`http://localhost/api/backups/${configId}/restore-test`),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      runs: Array<{ id: string }>;
      lastSuccess: string | null;
    };
    expect(listedBody.runs[0]?.id).toBe(startedBody.id);
    expect(listedBody.lastSuccess).toBeTruthy();

    const missing = await getRestoreTest(
      new NextRequest(`http://localhost/api/backups/nope/restore-test`),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missing.status).toBe(404);
  });

  test('MCP test_restore waits by default and denies read_only', async () => {
    const { configId } = await seedPathBackup();
    const { testRestoreOp } = await import('@/lib/mcp/operations');
    const readOnly = (await testRestoreOp(
      { canRemoteExec: false, canWrite: false, via: 'bearer' },
      configId
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(readOnly.isError).toBe(true);
    expect(readOnly.content[0]?.text).toMatch(/read_only/);

    const result = await testRestoreOp(
      { ...sessionCtx, via: 'session' },
      configId,
      null,
      true
    );
    const body = JSON.parse(result.content[0]!.text) as { kind: string; status: string };
    expect(body.kind).toBe('restore_test');
    expect(body.status).toBe('ok');

    const quick = await testRestoreOp(
      { canRemoteExec: false, canWrite: true, via: 'bearer' },
      configId,
      null,
      false
    );
    const quickBody = JSON.parse(quick.content[0]!.text) as { verifyId: string; status: string };
    expect(quickBody.status).toBe('running');
    // wait for it to finish so cleanup is deterministic
    const deadline = Date.now() + 8000;
    for (;;) {
      const done = await getVerifyRunView(quickBody.verifyId);
      if (done && done.status !== 'running' && done.status !== 'waiting') {
        expect(done.kind).toBe('restore_test');
        break;
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for restore test');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
});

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

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-mcp-verify-'));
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
const { verifyBackupOp, repairBackupOp, getVerificationOp, listHistoryOp } =
  await import('./operations');
const { resetVerifyJobsForTests } = await import('@/lib/backup/verify-runs');
const { auditLog, backupConfigs, backupHistory, verifyRuns } = schema;

const sessionCtx = { canRemoteExec: true, canWrite: true, via: 'session' as const };
const readOnlyCtx = {
  canRemoteExec: false,
  canWrite: false,
  via: 'bearer' as const,
  actor: { tokenName: 'reader' },
};

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  resetVerifyJobsForTests();
  await testDb.delete(verifyRuns);
  await testDb.delete(backupHistory);
  await testDb.delete(backupConfigs);
  await testDb.delete(auditLog);
});

afterEach(() => {
  resetVerifyJobsForTests();
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(root, { recursive: true, force: true });
});

let seq = 0;
async function seedBackup(options: { corruptPack?: boolean } = {}) {
  seq += 1;
  const configId = `cfg-${seq}`;
  const destinationDir = await fs.mkdtemp(path.join(root, 'dest-'));
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `MCP verify ${seq}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(root, 'src'),
    destinationKind: 'local',
    destinationPath: destinationDir,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
  });
  const store = createLocalChunkStore({ baseDir: destinationDir });
  const sourceFile = path.join(root, `${configId}.gz`);
  await fs.writeFile(
    sourceFile,
    gzipSync(Buffer.from('mcp verify payload '.repeat(20_000)))
  );
  const landed = await landChunkedArtifact({
    localFilePath: sourceFile,
    archiveName: 'db.sql.gz',
    store,
    manifestRelPath: chunkManifestName('db.sql.gz'),
    encryption: null,
  });
  await testDb.insert(backupHistory).values({
    id: `hist-${configId}`,
    configId,
    startTime: new Date(),
    endTime: new Date(),
    status: 'success',
    artifactPath: path.join(destinationDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
    configSnapshot: JSON.stringify({ enableDedup: true }),
  });
  if (options.corruptPack) {
    const packs = await store.listPacks();
    const packPath = path.join(
      destinationDir,
      '.lazybackup-chunks',
      'packs',
      `${packs[0]!.name}.pack`
    );
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0x01;
    await fs.writeFile(packPath, bytes);
  }
  return configId;
}

function parseResult(result: unknown) {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text);
}

describe('MCP verify/repair tools', () => {
  test('verify_backup wait=false + get_verification + wait=true', async () => {
    const configId = await seedBackup();
    const started = await verifyBackupOp(sessionCtx, configId, false, false);
    const startedBody = parseResult(started) as { verifyId: string; status: string };
    expect(startedBody.status).toBe('running');
    expect(startedBody.verifyId).toBeTruthy();

    // Wait for completion through get_verification polling.
    let row: { status: string; result: { ok: boolean } | null } | null = null;
    const deadline = Date.now() + 8000;
    for (;;) {
      row = parseResult(await getVerificationOp(sessionCtx, startedBody.verifyId));
      if (row && row.status !== 'running') break;
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(row?.status).toBe('ok');
    expect(row?.result?.ok).toBe(true);

    const waited = await verifyBackupOp(sessionCtx, configId, true, true);
    const waitedBody = parseResult(waited) as { status: string; readData: boolean };
    expect(waitedBody.status).toBe('ok');
    expect(waitedBody.readData).toBe(true);
  });

  test('read_only tokens can run quick checks but deep and repair are denied', async () => {
    const configId = await seedBackup();
    const quick = await verifyBackupOp(readOnlyCtx, configId, false, true);
    const quickBody = parseResult(quick) as { status: string };
    expect(quickBody.status).toBe('ok');

    const deep = (await verifyBackupOp(readOnlyCtx, configId, true, false)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(deep.isError).toBe(true);
    expect(deep.content[0]?.text).toMatch(/read_only/);

    const repair = (await repairBackupOp(readOnlyCtx, configId, true, false)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(repair.isError).toBe(true);
    expect(repair.content[0]?.text).toMatch(/read_only/);
  });

  test('repair_backup requires confirm, audits repair and returns the repaired row', async () => {
    const configId = await seedBackup({ corruptPack: true });
    const noConfirm = (await repairBackupOp(sessionCtx, configId, false, false)) as {
      isError?: boolean;
    };
    expect(noConfirm.isError).toBe(true);

    const deep = parseResult(
      await verifyBackupOp(sessionCtx, configId, true, true)
    ) as { status: string };
    expect(deep.status).toBe('problems');

    const actor = { tokenName: 'agent-token' };
    const repaired = await repairBackupOp(
      { canRemoteExec: false, canWrite: true, via: 'bearer', actor },
      configId,
      true,
      true
    );
    const repairedBody = parseResult(repaired) as {
      kind: string;
      status: string;
      result: { repair: unknown; verify: unknown };
    };
    expect(repairedBody.kind).toBe('repair');
    expect(['ok', 'problems']).toContain(repairedBody.status);
    expect(repairedBody.result.repair).toBeDefined();
    expect(repairedBody.result.verify).toBeDefined();

    const auditRows = await testDb.query.auditLog.findMany({
      where: eq(auditLog.action, 'repair_backup'),
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.tokenName).toBe('agent-token');
    expect(auditRows[0]?.ok).toBe(true);
  });

  test('list_history and get_history expose parsed artifactDamage', async () => {
    const configId = await seedBackup();
    const damage = {
      missingChunks: 1,
      damagedChunks: 2,
      verifyRunId: 'v1',
      detectedAt: new Date().toISOString(),
    };
    await testDb
      .update(backupHistory)
      .set({ artifactDamage: JSON.stringify(damage) })
      .where(eq(backupHistory.configId, configId));
    const listed = parseResult(
      await listHistoryOp(sessionCtx, { configId })
    ) as Array<{ artifactDamage: unknown }>;
    expect(listed[0]?.artifactDamage).toEqual(damage);
  });
});

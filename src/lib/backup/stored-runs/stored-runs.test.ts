import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { useMigratedTestDb } from '@/lib/db/test-db';
import {
  ageKeys,
  backupConfigs,
  backupHistory,
  s3Profiles,
  servers,
} from '@/lib/db/schema';
import { startFakeS3 } from '@/lib/s3/testing/fake-s3';

process.env.NEXT_RUNTIME = 'nodejs';
process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';
setDefaultTimeout(30_000);

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;

const { executeBackup, restorePathBackup } = await import('@/lib/backup');
const { createBackupHistoryEntry } = await import('../history');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { applyDestinationRetention } = await import('../retention-apply');
const { configHasDedupHistory } = await import('../dedup-history');
const { CHUNK_STORE_DIR } = await import('@/lib/dedup');
const { scanStoredRuns, importStoredRuns } = await import('./index');

const s3 = startFakeS3();
const { allowPrivateEndpoint: _allowPrivateEndpoint, ...s3ProfileFields } = s3.profile;
const previousEnv = {
  storage: process.env.BACKUP_STORAGE_PATH,
  allow: process.env.ALLOW_ARBITRARY_LOCAL_PATHS,
};
let root: string;
let source: string;
let destination: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-stored-runs-'));
  source = path.join(root, 'source');
  destination = path.join(root, 'destination');
  await fs.mkdir(source, { recursive: true });
  process.env.BACKUP_STORAGE_PATH = path.join(root, 'storage');
  process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true';
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(servers);
  await db.delete(s3Profiles);
  await db.delete(ageKeys);
  s3.objects.clear();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  if (previousEnv.storage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousEnv.storage;
  if (previousEnv.allow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousEnv.allow;
  s3.stop(true);
  await testDb.close();
});

async function insertConfig(values: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const id = values.id ?? 'cfg';
  await db.insert(backupConfigs).values({
    id,
    name: 'Site',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: source,
    destinationKind: 'local',
    destinationPath: destination,
    schedule: '0 2 * * *',
    enableVersioning: true,
    versionsToKeep: 5,
    ...values,
  });
  return id;
}

async function loadConfig(id = 'cfg') {
  return (await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: {
      server: true,
      destinationServer: true,
      sourceS3Profile: true,
      destinationS3Profile: true,
      destinationPeer: true,
      sourceGitRepo: true,
    },
  }))!;
}

async function runBackup(id = 'cfg') {
  const config = await loadConfig(id);
  const entry = await createBackupHistoryEntry(id);
  await executeBackup(config, entry!.id);
  return (await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, entry!.id),
  }))!;
}

async function dropHistory() {
  await db.delete(backupHistory);
}

async function writeTree(dir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
}

async function readTree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const stack = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const entries = await fs.readdir(relDir ? path.join(dir, relDir) : dir, {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(rel);
      else out[rel] = await fs.readFile(path.join(dir, rel), 'utf8');
    }
  }
  return out;
}

describe('stored runs on a local destination', () => {
  test('plain versioned tree: skipped while known, then scan, import, restore, no duplicates', async () => {
    const tree = { 'a.txt': 'alpha', 'sub/b.bin': 'beta', '.hidden': 'dot' };
    await writeTree(source, tree);
    await insertConfig();
    const original = await runBackup();
    expect(original.status).toBe('success');

    const before = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(before.items).toHaveLength(0);

    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.warnings).toEqual([]);
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).toMatch(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
    expect(item.complete).toBe(false);
    expect(item.encrypted).toBe(false);
    expect(item.fromVersionName).toBe(true);
    expect(item.artifactPath).toBe(path.join(destination, item.versionName!));

    const first = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(first.imported).toHaveLength(1);
    expect(first.skipped).toEqual([]);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, first.imported[0]!.historyId),
    }))!;
    expect(row.status).toBe('success');
    expect(row.artifactPath).toBe(item.artifactPath);
    expect(row.versionPath).toBe(item.artifactPath);
    expect(row.logOutput).toContain('Imported from storage on ');
    expect(row.artifactSha256).toBeNull();
    const snapshot = JSON.parse(row.configSnapshot!);
    expect(snapshot.enableDedup).toBe(false);
    expect(snapshot.enableEncryption).toBe(false);
    expect(snapshot.enableVersioning).toBe(true);
    expect(row.startTime.getTime()).toBe(new Date(item.createdAt).getTime());

    const target = path.join(root, 'restored');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual(tree);

    const again = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(again.items).toHaveLength(0);
    const repeat = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(repeat.imported).toHaveLength(0);
    expect(repeat.skipped).toHaveLength(1);
  });

  test('deduplicated run is detected from its manifest even after the config switched dedup off', async () => {
    await writeTree(source, { 'one.txt': 'one', 'sub/two.txt': 'two' });
    await insertConfig({ enableDedup: true });
    const original = await runBackup();
    expect(original.artifactPath).toMatch(/\.chunks\.json$/);
    const manifestBytes = await fs.readFile(original.artifactPath!);
    const manifestHash = createHash('sha256').update(manifestBytes).digest('hex');

    await dropHistory();
    // Current config no longer uses dedup: the file decides the run's format.
    await db
      .update(backupConfigs)
      .set({ enableDedup: false })
      .where(eq(backupConfigs.id, 'cfg'));
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('dedup');
    expect(item.versionName).not.toBeNull();
    expect(item.complete).toBe(true);

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    expect(row.artifactSha256).toBe(manifestHash);
    expect(JSON.parse(row.configSnapshot!).enableDedup).toBe(true);

    const target = path.join(root, 'restored-dedup');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual({ 'one.txt': 'one', 'sub/two.txt': 'two' });

    // Retention runs chunk GC because an imported run used dedup; the manifest's
    // chunks stay alive and a restore still works afterwards.
    expect(await configHasDedupHistory('cfg')).toBe(true);
    const config = await loadConfig();
    const retention = await applyDestinationRetention({
      config,
      localDestination: destination,
      artifactPath: row.artifactPath!,
      historyId: row.id,
      dedupHistoryUsed: true,
    });
    expect(retention.fileRetentionLog).not.toContain('removed 1 pack');
    const packs = await fs.readdir(path.join(destination, CHUNK_STORE_DIR, 'packs'));
    expect(packs.length).toBeGreaterThan(0);
    const target2 = path.join(root, 'restored-dedup-2');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target2,
    });
    expect(await readTree(target2)).toEqual({ 'one.txt': 'one', 'sub/two.txt': 'two' });
  });

  test('encrypted path archive: detected as archive, snapshot keeps encryption, restore decrypts', async () => {
    const pair = await generateAgeKeyPair();
    await db.insert(ageKeys).values({
      id: 'key',
      label: 'Key',
      identity: pair.identity,
      recipient: pair.recipient,
      status: 'active',
    });
    await writeTree(source, { 'secret.txt': 'hello age' });
    await insertConfig({ enableEncryption: true });
    const original = await runBackup();
    expect(original.artifactPath).toMatch(/\.tar\.gz\.age$/);
    const archiveHash = createHash('sha256')
      .update(await fs.readFile(original.artifactPath!))
      .digest('hex');

    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('archive');
    expect(item.encrypted).toBe(true);

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    expect(row.artifactSha256).toBe(archiveHash);
    expect(JSON.parse(row.configSnapshot!).enableEncryption).toBe(true);
    expect(JSON.parse(row.configSnapshot!).enableDedup).toBe(false);

    const target = path.join(root, 'restored-encrypted');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual({ 'secret.txt': 'hello age' });
  });

  test('non-versioned plain tree at the destination root is offered once and restorable', async () => {
    const tree = { 'root.txt': 'r', 'dir/nested.txt': 'n' };
    await writeTree(source, tree);
    await insertConfig({ enableVersioning: false });
    await runBackup();
    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).toBeNull();
    expect(item.complete).toBe(false);
    expect(item.artifactPath).toBe(destination);
    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    expect(row.versionPath).toBeNull();
    expect(JSON.parse(row.configSnapshot!).enableVersioning).toBe(false);
    const target = path.join(root, 'restored-root-tree');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual(tree);
    expect((await scanStoredRuns('cfg', { timeZone: 'UTC' })).items).toHaveLength(0);
  });

  test('a plain folder whose only file is named like an archive stays a tree', async () => {
    const inner = path.join(root, 'inner');
    await writeTree(inner, { 'innocent.txt': 'inside the user archive' });
    const archivePath = path.join(source, 'site.tar.gz');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('tar', ['-czf', archivePath, '-C', inner, 'innocent.txt']);
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exit ${code}`))));
    });
    const archiveBytes = await fs.readFile(archivePath);
    await insertConfig({ enableVersioning: true });
    const original = await runBackup();
    expect(original.status).toBe('success');

    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).not.toBeNull();
    expect(item.artifactPath).toBe(path.join(destination, item.versionName!));

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    const target = path.join(root, 'restored-archive-named-file');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(Object.keys(await readTree(target))).toEqual(['site.tar.gz']);
    expect(await fs.readFile(path.join(target, 'site.tar.gz'))).toEqual(archiveBytes);
  });

  test('a non-versioned plain folder with only archive-named files stays a tree', async () => {
    await writeTree(source, { 'one.tar.gz': 'first file', 'two.sql.gz': 'second file' });
    await insertConfig({ enableVersioning: false });
    const original = await runBackup();
    expect(original.status).toBe('success');

    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).toBeNull();
    expect(item.artifactPath).toBe(destination);

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    const target = path.join(root, 'restored-archive-named-files');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual({
      'one.tar.gz': 'first file',
      'two.sql.gz': 'second file',
    });
  });

  test('foreign version folders and folders of other configs are never offered', async () => {
    for (const version of ['2026-01-01_00-00-00', '2026-01-02_00-00-00']) {
      await writeTree(path.join(destination, version), { 'f.txt': version });
    }
    await insertConfig({ id: 'other', name: 'Other' });
    await db.insert(backupHistory).values({
      id: 'other-row',
      configId: 'other',
      startTime: new Date(),
      endTime: new Date(),
      status: 'success',
      artifactPath: path.join(destination, '2026-01-01_00-00-00'),
      versionPath: path.join(destination, '2026-01-01_00-00-00'),
      configSnapshot: JSON.stringify({
        version: 1,
        capturedAt: new Date().toISOString(),
        sourceKind: 'local',
        sourceType: 'path',
        serverId: null,
        sourceS3ProfileId: null,
        sourceGitRepoId: null,
        sourcePath: '/x',
        dbEngine: null,
        dbName: null,
        volumeName: null,
        destinationKind: 'local',
        destinationServerId: null,
        destinationS3ProfileId: null,
        destinationPeerId: null,
        destinationPath: destination,
        enableEncryption: false,
        enableDedup: false,
        enableVersioning: true,
        preserveMetadata: false,
      }),
    });
    await insertConfig({ id: 'cfg', name: 'Mine' });
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items.map((item) => item.versionName)).toEqual(['2026-01-02_00-00-00']);
  });

  test('import is refused while a backup is active', async () => {
    await writeTree(source, { 'a.txt': 'a' });
    await insertConfig({ enableVersioning: true });
    await runBackup();
    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    await db.insert(backupHistory).values({
      id: 'active',
      configId: 'cfg',
      startTime: new Date(),
      status: 'running',
    });
    await expect(
      importStoredRuns('cfg', { confirm: true, ids: [scan.items[0]!.id] }, { timeZone: 'UTC' })
    ).rejects.toThrow(/already running/);
  });

  test('peer destinations and linked copies are refused', async () => {
    await insertConfig({ destinationKind: 'peer' });
    await expect(scanStoredRuns('cfg')).rejects.toThrow(/Bro Space/);

    await db.delete(backupConfigs);
    await insertConfig({ id: 'parent' });
    await insertConfig({
      id: 'copy',
      copyOfConfigId: 'parent',
      sourcePath: 'linked-copy',
      destinationPath: path.join(root, 'copy-destination'),
    });
    await expect(scanStoredRuns('copy')).rejects.toThrow(/parent/);
  });
});

describe('stored runs on S3 through the fake S3 seam', () => {
  test('versioned S3 tree: scan, import, restore without the manifest file list', async () => {
    await db.insert(s3Profiles).values({
      id: 's3p',
      name: 'Fake S3',
      ...s3ProfileFields,
    });
    await writeTree(source, { 'index.html': '<h1>hi</h1>', 'img/logo.txt': 'logo' });
    await insertConfig({
      destinationKind: 's3',
      destinationS3ProfileId: 's3p',
      destinationPath: 'site',
      enableVersioning: true,
    });
    const original = await runBackup();
    expect(original.status).toBe('success');
    expect(original.artifactSha256).toMatch(/^[0-9a-f]{64}$/);

    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.warnings).toEqual([]);
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).not.toBeNull();
    expect(item.complete).toBe(true);
    expect(item.artifactPath).toMatch(/^s3:\/\/test-bucket\/site\/\d{4}-\d{2}-\d{2}_/);

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    expect(row.artifactSha256).toBe(original.artifactSha256);
    expect(row.artifactSize).toBeNull();
    const snapshot = JSON.parse(row.configSnapshot!);
    expect(snapshot.destinationKind).toBe('s3');
    expect(snapshot.enableDedup).toBe(false);
    expect(snapshot.enableEncryption).toBe(false);
    expect(snapshot.destinationS3Location).toBe(
      `${s3ProfileFields.endpoint}|${s3ProfileFields.bucket}`
    );

    const target = path.join(root, 'restored-s3-tree');
    await restorePathBackup(row.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: target,
    });
    expect(await readTree(target)).toEqual({
      'index.html': '<h1>hi</h1>',
      'img/logo.txt': 'logo',
    });

    const again = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(again.items).toHaveLength(0);
  });

  test('an empty versioned S3 tree is skipped, not offered as an archive', async () => {
    await db.insert(s3Profiles).values({
      id: 's3p',
      name: 'Fake S3',
      ...s3ProfileFields,
    });
    await insertConfig({
      destinationKind: 's3',
      destinationS3ProfileId: 's3p',
      destinationPath: 'empty',
      enableVersioning: true,
      allowEmptySource: true,
    });
    const original = await runBackup();
    expect(original.status).toBe('success');
    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toEqual([]);
  });

  test('non-versioned S3 tree at the base prefix is offered once and not duplicated', async () => {
    await db.insert(s3Profiles).values({
      id: 's3p',
      name: 'Fake S3',
      ...s3ProfileFields,
    });
    await writeTree(source, { 'a.txt': 'a' });
    await insertConfig({
      destinationKind: 's3',
      destinationS3ProfileId: 's3p',
      destinationPath: 'www',
      enableVersioning: false,
    });
    await runBackup();
    await dropHistory();
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC' });
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('tree');
    expect(item.versionName).toBeNull();
    expect(item.complete).toBe(true);
    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC' }
    );
    expect(imported.imported).toHaveLength(1);
    expect((await scanStoredRuns('cfg', { timeZone: 'UTC' })).items).toHaveLength(0);
  });
});

describe('stored runs on an SSH server destination through a test session seam', () => {
  function fakeSession() {
    return {
      execCommand(command: string) {
        return new Promise<{ code: number | null; signal: null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn('sh', ['-c', command]);
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk) => (stdout += chunk));
            child.stderr.on('data', (chunk) => (stderr += chunk));
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, signal: null, stdout, stderr }));
          }
        );
      },
      dispose() {},
    };
  }

  test('lists remote version folders, imports an archive and records its sha256', async () => {
    await db.insert(servers).values({
      id: 'srv',
      name: 'Dest',
      host: 'dest.example',
      port: 22,
      username: 'backup',
      authType: 'key',
    });
    await fs.mkdir(destination, { recursive: true });
    const version = '2026-01-02_03-04-05';
    const versionDir = path.join(destination, version);
    await fs.mkdir(versionDir);
    const archiveName = 'site.tar.gz';
    const bytes = Buffer.from('not really a tar, just archive bytes for hashing');
    await fs.writeFile(path.join(versionDir, archiveName), bytes);
    await insertConfig({
      sourceType: 'docker_volume',
      sourcePath: 'data',
      destinationKind: 'server',
      destinationServerId: 'srv',
      destinationPath: destination,
      enableVersioning: true,
    });
    const deps = { connectToServer: async () => fakeSession() as never };
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC', ...deps });
    expect(scan.warnings).toEqual([]);
    expect(scan.items).toHaveLength(1);
    const item = scan.items[0]!;
    expect(item.kind).toBe('archive');
    expect(item.versionName).toBe(version);
    expect(item.complete).toBe(true);
    expect(item.encrypted).toBe(false);
    expect(item.createdAt).toBe('2026-01-02T03:04:05.000Z');
    expect(item.artifactPath).toBe(`${destination}/${version}/${archiveName}`);

    const imported = await importStoredRuns(
      'cfg',
      { confirm: true, ids: [item.id] },
      { timeZone: 'UTC', ...deps }
    );
    expect(imported.imported).toHaveLength(1);
    const row = (await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, imported.imported[0]!.historyId),
    }))!;
    expect(row.artifactSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(row.artifactPath).toBe(`${destination}/${version}/${archiveName}`);
    expect(row.versionPath).toBe(`${destination}/${version}`);
    expect(JSON.parse(row.configSnapshot!).destinationKind).toBe('server');
  });

  test('plain tree version on an SSH destination is marked possibly incomplete', async () => {
    await db.insert(servers).values({
      id: 'srv',
      name: 'Dest',
      host: 'dest.example',
      port: 22,
      username: 'backup',
      authType: 'key',
    });
    const version = '2026-01-03_00-00-00';
    await writeTree(path.join(destination, version), { 'x.txt': 'xxx' });
    await insertConfig({
      destinationKind: 'server',
      destinationServerId: 'srv',
      destinationPath: destination,
      enableVersioning: true,
    });
    const deps = { connectToServer: async () => fakeSession() as never };
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC', ...deps });
    expect(scan.items).toHaveLength(1);
    expect(scan.items[0]!.kind).toBe('tree');
    expect(scan.items[0]!.complete).toBe(false);
    expect(scan.items[0]!.fileCount).toBe(2);
  });

  test('remote symlinks are not followed as archives or version folders', async () => {
    await db.insert(servers).values({
      id: 'srv',
      name: 'Dest',
      host: 'dest.example',
      port: 22,
      username: 'backup',
      authType: 'key',
    });
    await fs.mkdir(destination, { recursive: true });
    const outsideFile = path.join(root, 'outside.tar.gz');
    await fs.writeFile(outsideFile, 'outside the destination');
    await fs.symlink(outsideFile, path.join(destination, 'site.tar.gz'));
    const outsideDir = path.join(root, 'outside-dir');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'leak.tar.gz'), 'outside folder');
    await fs.symlink(outsideDir, path.join(destination, '2026-01-01_00-00-00'));
    await insertConfig({
      sourceType: 'docker_volume',
      sourcePath: 'data',
      destinationKind: 'server',
      destinationServerId: 'srv',
      destinationPath: destination,
      enableVersioning: true,
    });
    const deps = { connectToServer: async () => fakeSession() as never };
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC', ...deps });
    expect(scan.items).toEqual([]);
  });

  test('remote names with newlines are read as one entry, not forged lines', async () => {
    await db.insert(servers).values({
      id: 'srv',
      name: 'Dest',
      host: 'dest.example',
      port: 22,
      username: 'backup',
      authType: 'key',
    });
    await fs.mkdir(destination, { recursive: true });
    const weirdName = 'notes\nF 0 0 forged.tar.gz';
    const weirdPath = path.join(destination, weirdName);
    await fs.writeFile(weirdPath, 'a real weird file');
    await insertConfig({
      sourceType: 'docker_volume',
      sourcePath: 'data',
      destinationKind: 'server',
      destinationServerId: 'srv',
      destinationPath: destination,
    });
    const deps = { connectToServer: async () => fakeSession() as never };
    const scan = await scanStoredRuns('cfg', { timeZone: 'UTC', ...deps });
    expect(scan.items.map((item) => item.artifactPath)).toEqual([weirdPath]);
  });

  test('password-only server destinations are refused', async () => {
    await db.insert(servers).values({
      id: 'srv',
      name: 'Dest',
      host: 'dest.example',
      port: 22,
      username: 'backup',
      authType: 'password',
      password: 'secret',
    });
    await insertConfig({
      destinationKind: 'server',
      destinationServerId: 'srv',
      destinationPath: destination,
    });
    await expect(scanStoredRuns('cfg')).rejects.toThrow(/SSH key/);
  });
});

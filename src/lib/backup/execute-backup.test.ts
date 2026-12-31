import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { useMigratedTestDb } from '@/lib/db/test-db';

process.env.NEXT_RUNTIME = 'nodejs';

const testDb = await useMigratedTestDb(mock);
afterAll(() => testDb.close());

const updateSuccess = mock(
  async (_historyId: string, _stats: Record<string, unknown>) => ({ id: _historyId })
);
const updateFailure = mock(
  async (
    _historyId: string,
    _error: unknown,
    _options?: { logOutput?: string; configId?: string; backupName?: string }
  ) => ({ id: _historyId })
);

// Bun module mocks are process-wide: keep the real history module and put it
// back after this file, or later files (linked-copy-skip, CI's non-isolated
// Alpine run) get the stub and never write their history rows.
const realHistory = { ...(await import('./history')) };
afterAll(() => {
  mock.module('@/lib/backup/history', () => realHistory);
  mock.module('./history', () => realHistory);
});

mock.module('@/lib/backup/history', () => ({
  createBackupHistoryEntry: mock(async (configId: string) => ({
    id: 'hist-created',
    configId,
    status: 'running',
  })),
  updateBackupHistorySuccess: updateSuccess,
  updateBackupHistoryFailure: updateFailure,
}));

mock.module('./history', () => ({
  createBackupHistoryEntry: mock(async (configId: string) => ({
    id: 'hist-created',
    configId,
    status: 'running',
  })),
  updateBackupHistorySuccess: updateSuccess,
  updateBackupHistoryFailure: updateFailure,
}));

const {
  executeBackup,
  shouldRunLifecycleCommands,
  lifecycleHookSkipReason,
  diskPreflightDeps,
  containerPathDeps,
} = await import(`./index.ts?real=${Date.now()}`);
import type { BackupConfigWithEndpoints } from './index';
import {
  acquireRunControl,
  cancelRun,
  triggerRunTimeout,
} from './run-control';

function baseLocalConfig(
  overrides: Partial<BackupConfigWithEndpoints> & {
    sourcePath: string;
    destinationPath: string;
  }
): BackupConfigWithEndpoints {
  return {
    id: 'cfg-1',
    name: 'Local path backup',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    schedule: '0 0 * * *',
    enabled: true,
    enableVersioning: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    ...overrides,
  };
}

describe('executeBackup', () => {
  let tmpRoot: string;
  const prevStorage = process.env.BACKUP_STORAGE_PATH;
  const prevAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

  beforeEach(async () => {
    updateSuccess.mockClear();
    updateFailure.mockClear();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-exec-'));
    process.env.BACKUP_STORAGE_PATH = tmpRoot;
    delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
    if (prevAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = prevAllow;
  });

  test('local → local path copies files and records success', async () => {
    const sourceDir = path.join(tmpRoot, 'src');
    const destDir = path.join(tmpRoot, 'dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
    });

    await executeBackup(config, 'hist-1');

    const copied = await fs.readFile(path.join(destDir, 'hello.txt'), 'utf8');
    expect(copied).toBe('hello world');
    expect(updateSuccess).toHaveBeenCalled();
    expect(updateFailure).not.toHaveBeenCalled();

    const successArgs = updateSuccess.mock.calls[0];
    expect(successArgs[0]).toBe('hist-1');
    expect(successArgs[1]).toMatchObject({ artifactPath: destDir });
  });

  test('a failed versioned run removes the version folder it allocated', async () => {
    const destRoot = path.join(tmpRoot, 'versioned-dest');
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'does-not-exist'),
      destinationPath: destRoot,
      enableVersioning: true,
      versionsToKeep: 3,
    });

    await expect(executeBackup(config, 'hist-version-fail')).rejects.toThrow();

    // An empty version folder would otherwise consume a retention slot on
    // every failed run and eventually evict good older backups.
    expect(await fs.readdir(destRoot).catch(() => [])).toEqual([]);
  });

  test('versioned local path runs hard-link unchanged files from the previous version', async () => {
    const sourceDir = path.join(tmpRoot, 'inc-src');
    const destRoot = path.join(tmpRoot, 'inc-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'same.txt'), 'unchanged content');
    await fs.writeFile(path.join(sourceDir, 'edited.txt'), 'version one');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destRoot,
      enableVersioning: true,
      versionsToKeep: 5,
    });

    await executeBackup(config, 'hist-inc-1');
    await fs.writeFile(path.join(sourceDir, 'edited.txt'), 'version two, longer');
    await executeBackup(config, 'hist-inc-2');

    const versions = (await fs.readdir(destRoot)).sort();
    expect(versions).toHaveLength(2);
    const [first, second] = versions.map((name) => path.join(destRoot, name));

    const sameA = await fs.stat(path.join(first!, 'same.txt'));
    const sameB = await fs.stat(path.join(second!, 'same.txt'));
    expect(sameB.ino).toBe(sameA.ino);
    expect(sameB.nlink).toBe(2);

    const editedA = await fs.stat(path.join(first!, 'edited.txt'));
    const editedB = await fs.stat(path.join(second!, 'edited.txt'));
    expect(editedB.ino).not.toBe(editedA.ino);
    expect(await fs.readFile(path.join(second!, 'edited.txt'), 'utf8')).toBe(
      'version two, longer'
    );
    expect(await fs.readFile(path.join(first!, 'edited.txt'), 'utf8')).toBe('version one');

    const secondLog = (updateSuccess.mock.calls[1]![1] as { logOutput?: string }).logOutput;
    expect(secondLog).toContain('Incremental: unchanged files hard-linked from');
  });

  test('preserveMetadata keeps hard links and xattrs on a local backup', async () => {
    const sourceDir = path.join(tmpRoot, 'meta-src');
    const destDir = path.join(tmpRoot, 'meta-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    const file = path.join(sourceDir, 'data.txt');
    await fs.writeFile(file, 'metadata payload');
    await fs.link(file, path.join(sourceDir, 'data-hardlink.txt'));

    const setXattr = spawnSync('setfattr', [
      '-n',
      'user.lazybackup-test',
      '-v',
      'kept',
      file,
    ]);
    const xattrSupported = setXattr.status === 0;

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
      preserveMetadata: true,
    });
    await executeBackup(config, 'hist-meta');

    const target = path.join(destDir, 'data.txt');
    const hardlink = path.join(destDir, 'data-hardlink.txt');
    const targetStat = await fs.stat(target);
    const linkStat = await fs.stat(hardlink);
    expect(linkStat.ino).toBe(targetStat.ino);
    expect(targetStat.nlink).toBeGreaterThanOrEqual(2);
    expect(await fs.readFile(hardlink, 'utf8')).toBe('metadata payload');
    if (xattrSupported) {
      const value = spawnSync('getfattr', [
        '--only-values',
        '-n',
        'user.lazybackup-test',
        target,
      ]);
      expect(value.status).toBe(0);
      expect(value.stdout.toString().trim()).toBe('kept');
    }
  });

  test('preserveMetadata fails with an actionable error when local rsync lacks ACL/xattr support', async () => {
    const fakeBin = path.join(tmpRoot, 'fake-bin');
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(
      path.join(fakeBin, 'rsync'),
      `#!/bin/sh\nprintf '%s\\n' 'rsync  version 3.0.9  protocol version 30' 'Capabilities:' '  no ACLs, no xattrs'\n`,
      { mode: 0o755 }
    );
    const sourceDir = path.join(tmpRoot, 'meta-fail-src');
    const destDir = path.join(tmpRoot, 'meta-fail-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'a.txt'), 'x');
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ''}`;
    try {
      await expect(
        executeBackup(
          baseLocalConfig({
            sourcePath: sourceDir,
            destinationPath: destDir,
            preserveMetadata: true,
          }),
          'hist-meta-fail'
        )
      ).rejects.toThrow(/preserveMetadata requires rsync with ACLs and xattrs support.*does not support ACLs and xattrs/);
      expect(updateFailure).toHaveBeenCalled();
    } finally {
      process.env.PATH = previousPath;
    }
  });

  test('local sqlite database dump lands through the archive path', async () => {
    const { Database } = await import('bun:sqlite');
    const dbPath = path.join(tmpRoot, 'app.db');
    const destDir = path.join(tmpRoot, 'db-dest');
    const db = new Database(dbPath, { create: true });
    db.run('CREATE TABLE t (x INTEGER)');
    db.run('INSERT INTO t VALUES (7)');
    db.close();

    const config = baseLocalConfig({
      sourcePath: dbPath,
      destinationPath: destDir,
      sourceType: 'database',
      dbEngine: 'sqlite',
      dbClient: 'native',
      dbUser: 'sqlite',
    });

    await executeBackup(config, 'hist-db');

    const files = await fs.readdir(destDir);
    expect(files).toEqual(['app.sqlite.gz']);
    expect(updateFailure).not.toHaveBeenCalled();

    const successArgs = updateSuccess.mock.calls[0]!;
    expect(successArgs[1]).toMatchObject({
      artifactPath: path.join(destDir, 'app.sqlite.gz'),
    });
    const log = (successArgs[1] as { logOutput?: string }).logOutput ?? '';
    expect(log).toContain('Database Dump Backup');
    expect(log).toContain('Engine: sqlite');
    expect(log).toContain('Database:');

    const restored = path.join(tmpRoot, 'restored.db');
    await fs.writeFile(
      restored,
      gunzipSync(await fs.readFile(path.join(destDir, 'app.sqlite.gz')))
    );
    const check = new Database(restored, { readonly: true });
    const row = check.query('SELECT x FROM t').get() as { x: number };
    check.close();
    expect(row.x).toBe(7);
  });

  test('a failed direct local database dump leaves no partial archive', async () => {
    const destDir = path.join(tmpRoot, 'db-fail-dest');
    const config = baseLocalConfig({
      sourcePath: 'nonexistent_db',
      destinationPath: destDir,
      sourceType: 'database',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'postgres',
      dbHost: '127.0.0.1',
      dbPort: 1,
      dbPassword: 'wrong',
    });

    await expect(executeBackup(config, 'hist-db-fail')).rejects.toThrow();
    expect(updateFailure).toHaveBeenCalled();
    const files = await fs.readdir(destDir).catch(() => [] as string[]);
    expect(files).toEqual([]);
  });

  test('missing source server records failure and rethrows', async () => {
    const config = baseLocalConfig({
      sourcePath: '/tmp/x',
      destinationPath: path.join(tmpRoot, 'dest'),
      sourceKind: 'server',
      server: null,
    });

    await expect(executeBackup(config, 'hist-fail')).rejects.toThrow(
      /Source server is missing/i
    );
    expect(updateFailure).toHaveBeenCalled();
    expect(updateSuccess).not.toHaveBeenCalled();
  });

  test('S3 source with non-path sourceType fails early', async () => {
    const config = baseLocalConfig({
      sourcePath: 'prefix/',
      destinationPath: path.join(tmpRoot, 'dest'),
      sourceKind: 's3',
      sourceType: 'database',
      sourceS3Profile: {
        id: 's3-1',
        name: 'minio',
        endpoint: 'http://localhost:9000',
        region: 'us-east-1',
        bucket: 'backups',
        accessKeyId: 'x',
        secretAccessKey: 'y',
        forcePathStyle: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    await expect(executeBackup(config, 'hist-s3')).rejects.toThrow(
      /S3 sources only support path/i
    );
    expect(updateFailure).toHaveBeenCalled();
  });

  test('rejects local destination outside BACKUP_STORAGE_PATH', async () => {
    // The source must exist: inside a container a missing one fails first.
    await fs.mkdir(path.join(tmpRoot, 'src'), { recursive: true });
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'src'),
      destinationPath: '/etc/cron.d',
    });
    await expect(executeBackup(config, 'hist-path')).rejects.toThrow(/BACKUP_STORAGE_PATH/);
    expect(updateFailure).toHaveBeenCalled();
  });

  test('a missing local source in a container explains the container path', async () => {
    containerPathDeps.detectContainer = async () => true;
    try {
      const config = baseLocalConfig({
        sourcePath: path.join(tmpRoot, 'not-mounted'),
        destinationPath: path.join(tmpRoot, 'dest'),
      });
      await expect(executeBackup(config, 'hist-container-missing')).rejects.toThrow(
        /inside the LazyBackup container/
      );
      expect(updateFailure).toHaveBeenCalled();
    } finally {
      delete containerPathDeps.detectContainer;
    }
  });

  test('peer destination fails fast when the peer is revoked', async () => {
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'src'),
      destinationPath: 'prefix',
      destinationKind: 'peer',
      destinationPeer: {
        id: 'peer-1',
        name: 'bro',
        status: 'revoked',
        transport: 'mailbox',
        remoteBaseUrl: '',
        quotaBytes: 1024,
        usedBytes: 0,
      } as never,
    });

    await expect(executeBackup(config, 'hist-revoked')).rejects.toThrow(
      /revoked; re-pair/i
    );
    expect(updateFailure).toHaveBeenCalled();
    expect(updateSuccess).not.toHaveBeenCalled();
  });

  test('instance meta-backup to S3 without passphrase fails closed', async () => {
    const config = baseLocalConfig({
      sourcePath: 'instance',
      destinationPath: 'prefix',
      sourceType: 'lazybackup_instance',
      destinationKind: 's3',
      destinationS3Profile: {
        id: 's3-1',
        name: 'minio',
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'backups',
        accessKeyId: 'x',
        secretAccessKey: 'y',
        forcePathStyle: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await expect(executeBackup(config, 'hist-inst')).rejects.toThrow(/passphrase/i);
    expect(updateFailure).toHaveBeenCalled();
  });

  test('a failing pre-backup command aborts before transfer and keeps the command log', async () => {
    const sourceDir = path.join(tmpRoot, 'prefail-src');
    const destRoot = path.join(tmpRoot, 'prefail-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destRoot,
      enableVersioning: true,
      versionsToKeep: 3,
      preBackupCommands: 'exit 1',
    });

    await expect(executeBackup(config, 'hist-prefail')).rejects.toThrow(/exit 1|Pre-backup/i);

    expect(updateFailure).toHaveBeenCalledTimes(1);
    expect(updateSuccess).not.toHaveBeenCalled();

    const failureOptions = updateFailure.mock.calls[0][2];
    expect(failureOptions?.logOutput).toContain('exit code: 1');
    expect(failureOptions?.logOutput).toContain('========== Pre-Backup Commands ==========');

    // No version folder (nor copied source files) is created before the abort.
    expect(await fs.readdir(destRoot).catch(() => [])).toEqual([]);
  });

  describe('disk preflight', () => {
    const GIB = 1024 * 1024 * 1024;
    const prevMode = process.env.DISK_PREFLIGHT;
    afterEach(() => {
      delete diskPreflightDeps.statfn;
      delete diskPreflightDeps.devfn;
      delete diskPreflightDeps.lastRunSizes;
      if (prevMode === undefined) delete process.env.DISK_PREFLIGHT;
      else process.env.DISK_PREFLIGHT = prevMode;
    });

    function tightDiskConfig(marker: string) {
      // Encrypted path → local: the archive is staged in the temp dir and the
      // ciphertext lands at the destination (same disk here: 20 GiB together).
      diskPreflightDeps.statfn = async () => ({ bavail: GIB, bsize: 1, blocks: 100 * GIB });
      diskPreflightDeps.devfn = async () => 1;
      diskPreflightDeps.lastRunSizes = async () => ({
        totalSize: 10 * GIB,
        transferredSize: 10 * GIB,
        artifactSize: 10 * GIB,
        artifactPath: path.join(tmpRoot, 'disk-dest', 'src.tar.gz.age'),
      });
      return baseLocalConfig({
        sourcePath: path.join(tmpRoot, 'disk-src'),
        destinationPath: path.join(tmpRoot, 'disk-dest'),
        enableEncryption: true,
        preBackupCommands: `touch ${JSON.stringify(marker)}\nexit 1`,
      });
    }

    test('aborts before pre-backup commands when the archive cannot fit', async () => {
      delete process.env.DISK_PREFLIGHT;
      const marker = path.join(tmpRoot, 'disk-pre-ran.txt');
      await expect(executeBackup(tightDiskConfig(marker), 'hist-disk-abort')).rejects.toThrow(
        /^Not enough disk space to start this run: /
      );

      expect(await fs.stat(marker).then(() => true).catch(() => false)).toBe(false);
      expect(updateSuccess).not.toHaveBeenCalled();
      expect(updateFailure).toHaveBeenCalledTimes(1);
      const [historyId, message, options] = updateFailure.mock.calls[0];
      expect(historyId).toBe('hist-disk-abort');
      expect(String(message)).toContain('has 1 GB free');
      expect(String(message)).toContain('need 20 GB together');
      expect(String(message)).toContain('DISK_PREFLIGHT=warn');
      // One message: no redundant `Low disk space:` line in the log.
      expect(options?.logOutput ?? '').not.toContain('Low disk space:');
      expect(await fs.readdir(path.join(tmpRoot, 'disk-dest')).catch(() => [])).toEqual([]);
    });

    test('DISK_PREFLIGHT=warn only warns and lets the run start', async () => {
      process.env.DISK_PREFLIGHT = 'warn';
      const marker = path.join(tmpRoot, 'disk-pre-warn.txt');
      await expect(executeBackup(tightDiskConfig(marker), 'hist-disk-warn')).rejects.toThrow(
        /Pre-backup/i
      );

      expect(await fs.stat(marker).then(() => true).catch(() => false)).toBe(true);
      const options = updateFailure.mock.calls[0][2];
      expect(options?.logOutput).toContain('Low disk space:');
    });
  });

  test('pre-backup commands after a failure still run for cleanup', async () => {
    const marker = path.join(tmpRoot, 'ran.txt');
    const destRoot = path.join(tmpRoot, 'marker-dest');

    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'marker-src'),
      destinationPath: destRoot,
      preBackupCommands: `exit 1\ntouch ${marker}`,
    });

    await expect(executeBackup(config, 'hist-prefail-cleanup')).rejects.toThrow(/Pre-backup/i);

    expect(await fs.stat(marker).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.readdir(destRoot).catch(() => [])).toEqual([]);
  });

  test('successful pre-backup commands keep the run successful and log them', async () => {
    const sourceDir = path.join(tmpRoot, 'preok-src');
    const destDir = path.join(tmpRoot, 'preok-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
      preBackupCommands: 'true',
    });

    await executeBackup(config, 'hist-preok');

    expect(updateSuccess).toHaveBeenCalledTimes(1);
    expect(updateFailure).not.toHaveBeenCalled();

    const successStats = updateSuccess.mock.calls[0][1] as { logOutput?: string };
    expect(successStats.logOutput).toContain('Pre-Backup Commands');
    expect(successStats.logOutput).toContain('exit code: 0');
  });

  test('post-backup commands run after a successful run with the LB_* environment', async () => {
    const sourceDir = path.join(tmpRoot, 'post-src');
    const destDir = path.join(tmpRoot, 'post-dest');
    const marker = path.join(tmpRoot, 'post-env.txt');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
      postBackupCommands: `test -f "$LB_ARTIFACT/hello.txt" && printf '%s|%s|%s|%s' "$LB_STATUS" "$LB_HISTORY_ID" "$LB_BACKUP_ID" "$LB_ERROR" > ${JSON.stringify(marker)}`,
    });

    await executeBackup(config, 'hist-post');

    expect(updateSuccess).toHaveBeenCalledTimes(1);
    expect(updateFailure).not.toHaveBeenCalled();
    expect(await fs.readFile(marker, 'utf8')).toBe('success|hist-post|cfg-1|');

    const successStats = updateSuccess.mock.calls[0][1] as { logOutput?: string };
    expect(successStats.logOutput).toContain('Post-Backup Commands');
    expect(successStats.logOutput).toContain('$ test -f');
  });

  test('a failing post-backup command keeps the run successful and logs it', async () => {
    const sourceDir = path.join(tmpRoot, 'postfail-src');
    const destDir = path.join(tmpRoot, 'postfail-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
      postBackupCommands: 'echo post-hook-output; exit 9',
    });

    await executeBackup(config, 'hist-postfail');

    expect(updateFailure).not.toHaveBeenCalled();
    expect(updateSuccess).toHaveBeenCalledTimes(1);
    const successStats = updateSuccess.mock.calls[0][1] as { logOutput?: string };
    expect(successStats.logOutput).toContain('Post-backup command failed (exit 9)');
    expect(successStats.logOutput).toContain('post-hook-output');
    // The artifact is still there.
    expect(await fs.readFile(path.join(destDir, 'hello.txt'), 'utf8')).toBe('hello world');
  });

  test('on-failure commands run for a failed run with LB_STATUS=failed and LB_ERROR', async () => {
    const marker = path.join(tmpRoot, 'failure-env.txt');
    const postMarker = path.join(tmpRoot, 'post-should-not-run.txt');
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'missing-source'),
      destinationPath: path.join(tmpRoot, 'failure-dest'),
      postBackupCommands: `touch ${JSON.stringify(postMarker)}`,
      onFailureCommands: `printf '%s|%s|%s' "$LB_STATUS" "$LB_HISTORY_ID" "$LB_ERROR" > ${JSON.stringify(marker)}`,
    });

    await expect(executeBackup(config, 'hist-onfail')).rejects.toThrow();

    expect(updateSuccess).not.toHaveBeenCalled();
    expect(updateFailure).toHaveBeenCalledTimes(1);
    expect(await fs.stat(postMarker).then(() => true).catch(() => false)).toBe(false);
    const content = await fs.readFile(marker, 'utf8');
    expect(content.startsWith('failed|hist-onfail|')).toBe(true);
    expect(content).toContain('missing-source');
    const options = updateFailure.mock.calls[0][2];
    expect(options?.logOutput).toContain('On-Failure Commands');
  });

  test('on-failure command errors are only logged on the failed run', async () => {
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'missing-source-2'),
      destinationPath: path.join(tmpRoot, 'failure-dest-2'),
      onFailureCommands: 'exit 4',
    });

    await expect(executeBackup(config, 'hist-onfail-error')).rejects.toThrow();

    expect(updateFailure).toHaveBeenCalledTimes(1);
    const [, message, options] = updateFailure.mock.calls[0];
    expect(message).not.toBe('On-failure command failed');
    expect(options?.logOutput).toContain('On-failure command failed (exit 4): exit 4');
  });

  test('a user cancel without pre-backup commands skips on-failure commands but a time limit runs them', async () => {
    const userMarker = path.join(tmpRoot, 'user-cancel-hook.txt');
    const timeoutMarker = path.join(tmpRoot, 'timeout-hook.txt');

    const cancelling = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'cancel-hook-src'),
      destinationPath: path.join(tmpRoot, 'cancel-hook-dest'),
      onFailureCommands: `touch ${JSON.stringify(userMarker)}`,
    });
    const cancelHandle = acquireRunControl('hist-user-cancel-hook');
    try {
      expect(cancelRun('hist-user-cancel-hook')).toBe(true);
      await expect(executeBackup(cancelling, 'hist-user-cancel-hook')).rejects.toThrow(
        'Cancelled by user'
      );
    } finally {
      cancelHandle.finish();
    }
    expect(await fs.stat(userMarker).then(() => true).catch(() => false)).toBe(false);
    const cancelOptions = updateFailure.mock.calls.at(-1)?.[2];
    expect(cancelOptions?.logOutput ?? '').not.toContain('On-Failure Commands');

    const timingOut = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'timeout-hook-src'),
      destinationPath: path.join(tmpRoot, 'timeout-hook-dest'),
      onFailureCommands: `touch ${JSON.stringify(timeoutMarker)}`,
    });
    const timeoutHandle = acquireRunControl('hist-timeout-hook', { timeoutMinutes: 5 });
    try {
      expect(triggerRunTimeout('hist-timeout-hook')).toBe(true);
      await expect(executeBackup(timingOut, 'hist-timeout-hook')).rejects.toThrow(
        'Cancelled: run exceeded its time limit'
      );
    } finally {
      timeoutHandle.finish();
    }
    expect(await fs.stat(timeoutMarker).then(() => true).catch(() => false)).toBe(true);
  });

  test('a user cancel before pre-backup commands start still skips on-failure commands', async () => {
    const preMarker = path.join(tmpRoot, 'pre-never-started.txt');
    const hookMarker = path.join(tmpRoot, 'hook-never-started.txt');
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'cancel-pre-src'),
      destinationPath: path.join(tmpRoot, 'cancel-pre-dest'),
      preBackupCommands: `touch ${JSON.stringify(preMarker)}`,
      onFailureCommands: `touch ${JSON.stringify(hookMarker)}`,
    });
    const handle = acquireRunControl('hist-cancel-before-pre');
    try {
      expect(cancelRun('hist-cancel-before-pre')).toBe(true);
      await expect(executeBackup(config, 'hist-cancel-before-pre')).rejects.toThrow(
        'Cancelled by user'
      );
    } finally {
      handle.finish();
    }
    expect(await fs.stat(preMarker).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(hookMarker).then(() => true).catch(() => false)).toBe(false);
    const options = updateFailure.mock.calls.at(-1)?.[2];
    expect(options?.logOutput ?? '').not.toContain('On-Failure Commands');
  });

  test('a user cancel during pre-backup commands runs on-failure with LB_STATUS=cancelled', async () => {
    const preMarker = path.join(tmpRoot, 'pre-running.txt');
    const hookMarker = path.join(tmpRoot, 'hook-cancelled.txt');
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'cancel-pre-running-src'),
      destinationPath: path.join(tmpRoot, 'cancel-pre-running-dest'),
      preBackupCommands: `touch ${JSON.stringify(preMarker)}\nsleep 5`,
      onFailureCommands: `printf '%s|%s' "$LB_STATUS" "$LB_ERROR" > ${JSON.stringify(hookMarker)}`,
    });
    const handle = acquireRunControl('hist-cancel-during-pre');
    const running = executeBackup(config, 'hist-cancel-during-pre');
    let started = false;
    for (let i = 0; i < 100; i += 1) {
      started = await fs.access(preMarker).then(() => true, () => false);
      if (started) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(started).toBe(true);
    try {
      expect(cancelRun('hist-cancel-during-pre')).toBe(true);
      await expect(running).rejects.toThrow('Cancelled by user');
    } finally {
      handle.finish();
    }
    expect(await fs.readFile(hookMarker, 'utf8')).toBe('cancelled|');
    const options = updateFailure.mock.calls.at(-1)?.[2];
    expect(options?.notify).toBe(false);
    expect(options?.logOutput).toContain('On-Failure Commands');
  });

  test('a failing pre-backup command still reaches on-failure commands with LB_STATUS=failed', async () => {
    const hookMarker = path.join(tmpRoot, 'hook-pre-failed.txt');
    const config = baseLocalConfig({
      sourcePath: path.join(tmpRoot, 'pre-fail-src'),
      destinationPath: path.join(tmpRoot, 'pre-fail-dest'),
      preBackupCommands: 'exit 3',
      onFailureCommands: `printf '%s' "$LB_STATUS" > ${JSON.stringify(hookMarker)}`,
    });
    await expect(executeBackup(config, 'hist-pre-failed')).rejects.toThrow(
      /Pre-backup command failed/
    );
    expect(await fs.readFile(hookMarker, 'utf8')).toBe('failed');
    const options = updateFailure.mock.calls.at(-1)?.[2];
    expect(options?.notify).toBe(true);
    expect(options?.logOutput).toContain('On-Failure Commands');
  });

  test('lifecycle hooks skip copies, S3, Git and instance sources', () => {
    expect(
      shouldRunLifecycleCommands({ sourceKind: 'server', sourceType: 'path' })
    ).toBe(true);
    expect(
      lifecycleHookSkipReason({ copyOfConfigId: 'parent-1', sourceKind: 'local' })
    ).toContain('linked copies');
    expect(
      lifecycleHookSkipReason({ linkedCopy: { parentConfigId: 'p' }, sourceKind: 'local' })
    ).toContain('linked copies');
    expect(lifecycleHookSkipReason({ sourceKind: 's3', sourceType: 'path' })).toContain(
      'S3 sources'
    );
    expect(lifecycleHookSkipReason({ sourceKind: 'git', sourceType: 'git_repo' })).toContain(
      'Git sources'
    );
    expect(
      lifecycleHookSkipReason({ sourceKind: 'local', sourceType: 'lazybackup_instance' })
    ).toContain('instance backups');
    expect(shouldRunLifecycleCommands({ copyOfConfigId: 'p', sourceKind: 'local' })).toBe(
      false
    );
  });

  test('a user-cancelled run fails with "Cancelled by user" and skips the failure webhook', async () => {
    const sourceDir = path.join(tmpRoot, 'cancel-src');
    const destDir = path.join(tmpRoot, 'cancel-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
    });

    const handle = acquireRunControl('hist-user-cancel');
    try {
      expect(cancelRun('hist-user-cancel')).toBe(true);
      await expect(executeBackup(config, 'hist-user-cancel')).rejects.toThrow(
        'Cancelled by user'
      );
    } finally {
      handle.finish();
    }

    expect(updateSuccess).not.toHaveBeenCalled();
    expect(updateFailure).toHaveBeenCalledTimes(1);
    const [historyId, message, options] = updateFailure.mock.calls[0];
    expect(historyId).toBe('hist-user-cancel');
    expect(message).toBe('Cancelled by user');
    expect(options?.notify).toBe(false);
    expect(options?.logOutput).toContain('Cancelled by user');
    // Nothing landed.
    expect(await fs.readdir(destDir).catch(() => [])).toEqual([]);
  });

  test('a run stopped by its time limit keeps the failure webhook', async () => {
    const sourceDir = path.join(tmpRoot, 'timeout-src');
    const destDir = path.join(tmpRoot, 'timeout-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');

    const config = baseLocalConfig({
      sourcePath: sourceDir,
      destinationPath: destDir,
    });

    const handle = acquireRunControl('hist-timeout', { timeoutMinutes: 5 });
    try {
      expect(triggerRunTimeout('hist-timeout')).toBe(true);
      await expect(executeBackup(config, 'hist-timeout')).rejects.toThrow(
        'Cancelled: run exceeded its time limit of 5 min'
      );
    } finally {
      handle.finish();
    }

    expect(updateSuccess).not.toHaveBeenCalled();
    expect(updateFailure).toHaveBeenCalledTimes(1);
    const [, message, options] = updateFailure.mock.calls[0];
    expect(message).toBe('Cancelled: run exceeded its time limit of 5 min');
    expect(options?.notify).toBe(true);
  });

  test('a missing SQLite source fails, is not created, and the last good backup stays', async () => {
    const source = path.join(tmpRoot, 'app', 'app.db');
    const destDir = path.join(tmpRoot, 'dest');
    await fs.mkdir(path.dirname(source));
    const { Database } = await import('bun:sqlite');
    const db = new Database(source, { create: true });
    db.run('CREATE TABLE t (x INTEGER)');
    db.close();
    for (const enableDedup of [false, true]) {
      updateSuccess.mockClear();
      const config = baseLocalConfig({
        sourceType: 'database',
        dbEngine: 'sqlite',
        dbName: source,
        dbClient: 'native',
        sourcePath: source,
        destinationPath: path.join(destDir, String(enableDedup)),
        enableDedup,
      });
      await executeBackup(config, 'hist-sqlite-ok');
      const { artifactPath, logOutput } = updateSuccess.mock.calls[0]![1] as {
        artifactPath: string;
        logOutput: string;
      };
      expect(logOutput).toContain('Database objects at backup: tables=1 ');
      const good = await fs.readFile(artifactPath);

      await fs.rename(source, `${source}.away`);
      await expect(executeBackup(config, 'hist-sqlite-gone')).rejects.toThrow(
        'SQLite database not found'
      );
      expect(updateSuccess).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(path.dirname(source))).toEqual(['app.db.away']);
      expect((await fs.readFile(artifactPath)).equals(good)).toBe(true);
      await fs.rename(`${source}.away`, source);
    }
  });

  test('every MySQL dump path passes the probed flags (events, GTID)', async () => {
    const bin = path.join(tmpRoot, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'mysql'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(bin, 'mysqldump'),
      `#!/bin/sh
case "$*" in *--version*) echo 'mysqldump  Ver 8.0.46 for Linux on x86_64'; exit 0;; esac
printf '%s\\n' "$*" >> '${bin}/dumps'
echo 'CREATE TABLE t (id int);'
`,
      { mode: 0o755 }
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`;
    try {
      for (const enableDedup of [false, true]) {
        await executeBackup(
          baseLocalConfig({
            sourceType: 'database',
            dbEngine: 'mysql',
            dbName: 'shop',
            dbUser: 'backup',
            dbPassword: 'pw',
            dbClient: 'native',
            sourcePath: 'shop',
            destinationPath: path.join(tmpRoot, `mysql-${enableDedup}`),
            enableDedup,
          }),
          `hist-mysql-${enableDedup}`
        );
      }
    } finally {
      process.env.PATH = previousPath;
    }
    const dumps = (await fs.readFile(path.join(bin, 'dumps'), 'utf8')).trim().split('\n');
    expect(dumps).toHaveLength(2);
    for (const args of dumps) {
      expect(args).toContain('--events');
      expect(args).toContain('--set-gtid-purged=OFF');
    }
  });
});

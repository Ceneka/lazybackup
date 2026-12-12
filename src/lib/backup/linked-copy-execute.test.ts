import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

process.env.NEXT_RUNTIME = 'nodejs';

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

const { executeLinkedCopy } = await import(`./index.ts?real=${Date.now()}`);
import type { BackupConfigWithEndpoints } from './index';

function copyConfig(
  overrides: Partial<BackupConfigWithEndpoints> & { destinationPath: string }
): BackupConfigWithEndpoints {
  return {
    id: 'copy-1',
    name: 'Daily web copy',
    copyOfConfigId: 'parent-1',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: 'linked-copy',
    schedule: '0 0 1 1 *',
    destinationKind: 'local',
    enabled: true,
    enableVersioning: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    destinationPeer: null,
    ...overrides,
  };
}

function parentConfig(
  destinationPath: string,
  overrides: Partial<BackupConfigWithEndpoints> = {}
): BackupConfigWithEndpoints {
  return {
    id: 'parent-1',
    name: 'Daily web',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/www',
    schedule: '0 2 * * *',
    destinationKind: 'local',
    destinationPath,
    enabled: true,
    enableVersioning: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    destinationPeer: null,
    ...overrides,
  };
}

describe('executeLinkedCopy', () => {
  let tmpRoot: string;
  const prevStorage = process.env.BACKUP_STORAGE_PATH;

  beforeEach(async () => {
    updateSuccess.mockClear();
    updateFailure.mockClear();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-copy-'));
    process.env.BACKUP_STORAGE_PATH = tmpRoot;
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
  });

  test('path parent: copies the parent destination tree to the copy destination', async () => {
    const parentDest = path.join(tmpRoot, 'parent-web');
    const copyDest = path.join(tmpRoot, 'copy-web');
    await fs.mkdir(parentDest, { recursive: true });
    await fs.writeFile(path.join(parentDest, 'index.html'), 'hello from parent');

    const copy = copyConfig({ destinationPath: copyDest });
    const parent = parentConfig(parentDest);

    await executeLinkedCopy(copy, 'hist-copy-1', {
      parentConfig: parent,
      parentSnapshot: null,
      parentRun: { id: 'hist-parent-1', artifactPath: parentDest, artifactSha256: null },
    });

    expect(await fs.readFile(path.join(copyDest, 'index.html'), 'utf8')).toBe(
      'hello from parent'
    );
    expect(updateFailure).not.toHaveBeenCalled();
    expect(updateSuccess).toHaveBeenCalledTimes(1);
    const [historyId, stats] = updateSuccess.mock.calls[0]!;
    expect(historyId).toBe('hist-copy-1');
    expect(stats).toMatchObject({ artifactPath: copyDest });
    expect(String((stats as { logOutput?: string }).logOutput)).toContain(
      'Linked copy of "Daily web" (run hist-parent-1)'
    );
  });

  test('versioned path copy lands inside a version folder', async () => {
    const parentDest = path.join(tmpRoot, 'parent-versioned');
    const copyDest = path.join(tmpRoot, 'copy-versioned');
    await fs.mkdir(parentDest, { recursive: true });
    await fs.writeFile(path.join(parentDest, 'app.js'), 'v1');

    const copy = copyConfig({
      destinationPath: copyDest,
      enableVersioning: true,
      versionsToKeep: 3,
    });
    await executeLinkedCopy(copy, 'hist-copy-versioned', {
      parentConfig: parentConfig(parentDest),
      parentSnapshot: null,
      parentRun: {
        id: 'hist-parent-versioned',
        artifactPath: parentDest,
        artifactSha256: null,
      },
    });

    const versions = await fs.readdir(copyDest);
    expect(versions).toHaveLength(1);
    expect(
      await fs.readFile(path.join(copyDest, versions[0]!, 'app.js'), 'utf8')
    ).toBe('v1');
  });

  test('archive parent: re-lands the parent artifact under its original name', async () => {
    const artifact = path.join(tmpRoot, 'app.sql.gz');
    const copyDest = path.join(tmpRoot, 'copy-db');
    await fs.writeFile(artifact, Buffer.from('compressed-dump-bytes'));

    const copy = copyConfig({ destinationPath: copyDest });
    const parent = parentConfig(path.dirname(artifact), {
      sourceType: 'database',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      sourcePath: 'appdb',
    });

    await executeLinkedCopy(copy, 'hist-copy-db', {
      parentConfig: parent,
      parentSnapshot: null,
      parentRun: {
        id: 'hist-parent-db',
        artifactPath: artifact,
        artifactSha256: null,
      },
    });

    const copied = await fs.readFile(path.join(copyDest, 'app.sql.gz'));
    expect(copied.toString()).toBe('compressed-dump-bytes');
    expect(updateFailure).not.toHaveBeenCalled();
    const stats = updateSuccess.mock.calls[0]![1] as {
      artifactPath?: string;
      logOutput?: string;
      fileCount?: number;
    };
    expect(stats.artifactPath).toBe(path.join(copyDest, 'app.sql.gz'));
    expect(stats.logOutput).toContain('Linked copy of "Daily web" (run hist-parent-db)');
    expect(stats.logOutput).toContain('Parent artifact:');
    expect(stats.fileCount).toBe(1);
  });

  test('archive copy failure is recorded on the copy history, not thrown away', async () => {
    const missingArtifact = path.join(tmpRoot, 'gone.sql.gz');
    const copyDest = path.join(tmpRoot, 'copy-missing');

    const copy = copyConfig({ destinationPath: copyDest });
    await expect(
      executeLinkedCopy(copy, 'hist-copy-fail', {
        parentConfig: parentConfig(tmpRoot, { sourceType: 'database' }),
        parentSnapshot: null,
        parentRun: {
          id: 'hist-parent-missing',
          artifactPath: missingArtifact,
          artifactSha256: null,
        },
      })
    ).rejects.toThrow();

    expect(updateFailure).toHaveBeenCalledTimes(1);
    const [historyId, , options] = updateFailure.mock.calls[0]!;
    expect(historyId).toBe('hist-copy-fail');
    expect(options?.configId).toBe('copy-1');
    expect(options?.backupName).toBe('Daily web copy');
    expect(options?.logOutput).toContain('Linked copy of "Daily web"');
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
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

// Restore the real module afterwards: without --isolate (the Alpine CI job)
// later files run executeBackup against the real history writes.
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

const { executeLinkedCopy, linkedCopyParentDestination, diskPreflightDeps } = await import(
  `./index.ts?real=${Date.now()}`
);
import type { BackupConfigWithEndpoints } from './index';
import { buildRestoreSnapshot } from './restore-snapshot';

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

  test('archive copy aborts on the disk preflight, sized from the parent run', async () => {
    const GIB = 1024 * 1024 * 1024;
    const artifact = path.join(tmpRoot, 'big.sql.gz');
    const copyDest = path.join(tmpRoot, 'copy-big');
    await fs.writeFile(artifact, Buffer.from('compressed-dump-bytes'));
    diskPreflightDeps.statfn = async () => ({ bavail: GIB, bsize: 1, blocks: 100 * GIB });
    diskPreflightDeps.devfn = async () => 1;
    try {
      await expect(
        executeLinkedCopy(copyConfig({ destinationPath: copyDest }), 'hist-copy-disk', {
          parentConfig: parentConfig(tmpRoot, { sourceType: 'database', dbEngine: 'postgres' }),
          parentSnapshot: null,
          parentRun: {
            id: 'hist-parent-big',
            artifactPath: artifact,
            artifactSha256: null,
            totalSize: 6 * GIB,
            artifactSize: 6 * GIB,
          },
        })
      ).rejects.toThrow(/^Not enough disk space to start this run: .*\(destination\) has 1 GB free/);
    } finally {
      delete diskPreflightDeps.statfn;
      delete diskPreflightDeps.devfn;
    }
    expect(updateSuccess).not.toHaveBeenCalled();
    const [historyId, message] = updateFailure.mock.calls[0]!;
    expect(historyId).toBe('hist-copy-disk');
    expect(String(message)).toContain('needs about 6 GB');
    expect(await fs.readdir(copyDest).catch(() => [])).toEqual([]);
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

  test('parent destination ids come from the run snapshot, not the edited live config', () => {
    const parent = parentConfig('/backups/web-new', {
      destinationKind: 'local',
      destinationServerId: null,
      destinationS3ProfileId: null,
    });
    const snapshot = {
      ...buildRestoreSnapshot(parent),
      destinationKind: 's3' as const,
      destinationS3ProfileId: 's3-old',
      destinationPath: 'web/2026-12-01_02-00-00',
    };

    expect(
      linkedCopyParentDestination({
        parentConfig: parent,
        parentSnapshot: snapshot,
        parentRun: { id: 'h', artifactPath: 's3://bucket/web/2026-12-01_02-00-00' },
      })
    ).toMatchObject({
      destinationKind: 's3',
      destinationS3ProfileId: 's3-old',
    });
  });

  test('path parent packed as an archive is re-landed as an archive, not rsynced', async () => {
    const artifact = path.join(tmpRoot, 'web.tar.gz');
    const copyDest = path.join(tmpRoot, 'copy-archive');
    await fs.writeFile(artifact, 'fake-path-archive-bytes');

    const parent = parentConfig(tmpRoot);
    const copy = copyConfig({ destinationPath: copyDest });
    await executeLinkedCopy(copy, 'hist-copy-archive', {
      parentConfig: parent,
      parentSnapshot: {
        ...buildRestoreSnapshot(parent),
        sourceType: 'path',
        enableEncryption: true,
      },
      parentRun: {
        id: 'hist-parent-archive',
        artifactPath: artifact,
        artifactSha256: null,
      },
    });

    expect(await fs.readFile(path.join(copyDest, 'web.tar.gz'), 'utf8')).toBe(
      'fake-path-archive-bytes'
    );
    expect(updateFailure).not.toHaveBeenCalled();
    const stats = updateSuccess.mock.calls[0]![1] as { logOutput?: string };
    expect(stats.logOutput).toContain('Archive: web.tar.gz');
  });

  test('archive copies apply the copy bandwidth limit and log it', async () => {
    const artifact = path.join(tmpRoot, 'app.sql.gz');
    const copyDest = path.join(tmpRoot, 'copy-bw');
    await fs.writeFile(artifact, Buffer.from('compressed-dump-bytes'));

    const copy = copyConfig({ destinationPath: copyDest, bandwidthLimitKbps: 512 });
    await executeLinkedCopy(copy, 'hist-copy-bw', {
      parentConfig: parentConfig(tmpRoot, { sourceType: 'database' }),
      parentSnapshot: null,
      parentRun: {
        id: 'hist-parent-bw',
        artifactPath: artifact,
        artifactSha256: null,
      },
    });

    const stats = updateSuccess.mock.calls[0]![1] as { logOutput?: string };
    expect(stats.logOutput).toContain('Bandwidth limit: 0.5 MB/s');
  });

  test('dedup parent → dedup copy streams with no temp archive and the same content as staging', async () => {
    const { landChunkedArtifact } = await import('@/lib/dedup/land');
    const { createLocalChunkStore } = await import('@/lib/dedup/store');
    const { chunkManifestName, parseChunkManifest } = await import('@/lib/dedup/manifest');
    const { gzipSync } = await import('zlib');
    const fsDefault = (await import('fs/promises')).default;

    const parentDest = path.join(tmpRoot, 'parent-db');
    const archiveName = 'app.sql.gz';
    const sql = Buffer.from(
      Array.from({ length: 40_000 }, (_, i) => `INSERT INTO t VALUES (${i}, '${(i * 7919) % 104729}');\n`).join('')
    );
    const gzPath = path.join(tmpRoot, archiveName);
    await fs.writeFile(gzPath, gzipSync(sql));
    const landed = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName,
      store: createLocalChunkStore({ baseDir: parentDest }),
      manifestRelPath: chunkManifestName(archiveName),
      encryption: null,
      packTargetBytes: 256 * 1024,
    });
    await fs.rm(gzPath);
    const parentManifestPath = path.join(parentDest, chunkManifestName(archiveName));
    const parent = parentConfig(parentDest, {
      sourceType: 'database',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      sourcePath: 'app',
      enableDedup: true,
    });
    const parentSnapshot = { ...buildRestoreSnapshot(parent), enableDedup: true };

    const runCopy = async (destName: string, staging: string | undefined) => {
      const prev = process.env.DEDUP_ARCHIVE_STAGING;
      if (staging === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
      else process.env.DEDUP_ARCHIVE_STAGING = staging;
      const created: string[] = [];
      const realMkdtemp = fsDefault.mkdtemp;
      fsDefault.mkdtemp = (async (prefix: string, ...rest: unknown[]) => {
        created.push(prefix);
        return (realMkdtemp as (...args: unknown[]) => Promise<string>)(prefix, ...rest);
      }) as typeof fsDefault.mkdtemp;
      updateSuccess.mockClear();
      updateFailure.mockClear();
      try {
        const copyDest = path.join(tmpRoot, destName);
        await executeLinkedCopy(
          copyConfig({ destinationPath: copyDest, enableDedup: true, sourceType: 'database' }),
          `hist-${destName}`,
          {
            parentConfig: parent,
            parentSnapshot,
            parentRun: {
              id: 'hist-parent-dedup',
              artifactPath: parentManifestPath,
              artifactSha256: landed.manifestSha256,
            },
          }
        );
        expect(updateFailure).not.toHaveBeenCalled();
        const stats = updateSuccess.mock.calls[0]![1] as { logOutput?: string; artifactPath?: string };
        const manifest = parseChunkManifest(await fs.readFile(stats.artifactPath!));
        return { manifest, stats, created, artifactPath: stats.artifactPath! };
      } finally {
        fsDefault.mkdtemp = realMkdtemp;
        if (prev === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
        else process.env.DEDUP_ARCHIVE_STAGING = prev;
      }
    };

    const streamed = await runCopy('copy-stream', undefined);
    const staged = await runCopy('copy-stage', 'stage');

    // `lazybackup-dedup-` is the staged archive dir; the copy's own landing
    // uses `lazybackup-dedup-land-` for its ~2 pack temps in both modes.
    const stagedArchiveDir = (prefix: string) => path.basename(prefix) === 'lazybackup-dedup-';
    expect(streamed.created.some(stagedArchiveDir)).toBe(false);
    expect(staged.created.some(stagedArchiveDir)).toBe(true);
    expect(streamed.stats.logOutput).toContain(
      'Deduplicated linked copy: streaming the archive from the chunk store'
    );
    expect(staged.stats.logOutput).toContain('Deduplicated linked copy: staging the archive');
    expect(path.basename(streamed.artifactPath)).toBe(chunkManifestName(archiveName));
    expect(path.basename(staged.artifactPath)).toBe(chunkManifestName(archiveName));
    expect(streamed.manifest.chunker).toEqual(staged.manifest.chunker);
    expect(streamed.manifest.contentSha256).toBe(staged.manifest.contentSha256);
    expect(streamed.manifest.rawSize).toBe(staged.manifest.rawSize);
    expect(streamed.manifest.chunks).toEqual(staged.manifest.chunks);
    const parentManifest = parseChunkManifest(await fs.readFile(parentManifestPath));
    expect(streamed.manifest.contentSha256).toBe(parentManifest.contentSha256);
  });

  test('an instance parent is skipped with a failed run, never vault-encrypted', async () => {
    const parent = parentConfig(tmpRoot, {
      sourceType: 'lazybackup_instance',
      instanceBackupPassphrase: 'passphrase-1234',
    });
    const copy = copyConfig({ destinationPath: path.join(tmpRoot, 'copy-instance') });

    await executeLinkedCopy(copy, 'hist-copy-instance', {
      parentConfig: parent,
      parentSnapshot: null,
      parentRun: {
        id: 'hist-parent-instance',
        artifactPath: path.join(tmpRoot, 'lazybackup-instance.tar.gz'),
        artifactSha256: null,
      },
    });

    expect(updateSuccess).not.toHaveBeenCalled();
    expect(updateFailure).toHaveBeenCalledTimes(1);
    const [, message, options] = updateFailure.mock.calls[0]!;
    expect(String(message)).toContain('instance');
    expect(options?.logOutput).toContain('instance');
  });
});

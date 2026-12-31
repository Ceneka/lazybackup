import { describe, expect, mock, test , afterAll} from 'bun:test';
import { spawnSync } from 'child_process';
import { createWriteStream } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip, gzipSync } from 'zlib';
import { pack } from 'tar-stream';
import {
  PeerRecallPendingError,
  PEER_RECALL_WAITING_MESSAGE,
} from '@/lib/peer/recall-pending';

process.env.NEXT_RUNTIME = 'nodejs';

type HistoryRow = {
  id: string;
  status: string;
  artifactPath: string | null;
  artifactRemoved?: boolean;
  configSnapshot?: string | null;
  backupConfig: Record<string, unknown> | null;
};

let historyFixture: HistoryRow | null = null;

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      peerDeletes: {
        findFirst: async () => null,
      },
      servers: {
        findFirst: async () => null,
      },
      s3Profiles: {
        findFirst: async () => null,
      },
      peers: {
        findFirst: async () => null,
      },
    },
  },
}));

const recall = { ...(await import('@/lib/peer/recall')) }; // copy: Bun patches the live namespace when mocked
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const {
  resolveLocalRestoreArtifact,
  resolveLocalPathRestoreTree,
  looksLikePathArchiveName,
  restoreDockerVolumeBackup,
  restoreDatabaseBackup,
  restorePathBackup,
} = await import(`./index.ts?real=${Date.now()}`);

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore full copies for later files.
  mock.restore();
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

describe('looksLikePathArchiveName', () => {
  test('detects packed archives', () => {
    expect(looksLikePathArchiveName('backup.tar.gz')).toBe(true);
    expect(looksLikePathArchiveName('backup.tar.gz.age')).toBe(true);
    expect(looksLikePathArchiveName('backup.tar.gz.chunks.json')).toBe(true);
    expect(looksLikePathArchiveName('prefix/dir/')).toBe(false);
    expect(looksLikePathArchiveName('app.sql.gz')).toBe(false);
  });
});

describe('resolveLocalRestoreArtifact', () => {
  test('returns local path when file exists', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-restore-'));
    const file = path.join(dir, 'vol.tar.gz');
    await fs.writeFile(file, 'data');
    try {
      const result = await resolveLocalRestoreArtifact({
        artifactPath: file,
        destinationKind: 'local',
      });
      expect(result.localPath).toBe(file);
      expect(result.tempDir).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('throws when local artifact is missing', async () => {
    await expect(
      resolveLocalRestoreArtifact({
        artifactPath: '/tmp/lazybackup-does-not-exist-xyz.tar.gz',
        destinationKind: 'local',
      })
    ).rejects.toThrow(/not found on disk/i);
  });

  test('rejects when expected sha256 does not match the file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-restore-'));
    const file = path.join(dir, 'vol.tar.gz.age');
    await fs.writeFile(file, 'ciphertext');
    try {
      await expect(
        resolveLocalRestoreArtifact({
          artifactPath: file,
          destinationKind: 'local',
          expectedSha256: '0'.repeat(64),
          decrypt: false,
        })
      ).rejects.toThrow(/SHA-256 mismatch/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('rejects password-only SSH destination', async () => {
    await expect(
      resolveLocalRestoreArtifact({
        artifactPath: '/tmp/x.tar.gz',
        destinationKind: 'server',
        destinationServer: {
          id: 's1',
          name: 'Offsite',
          authType: 'password',
        } as never,
      })
    ).rejects.toThrow(/password-only|SSH key/i);
  });

  test('rejects SSH destination when dest server is missing', async () => {
    await expect(
      resolveLocalRestoreArtifact({
        artifactPath: '/tmp/x.tar.gz',
        destinationKind: 'server',
      })
    ).rejects.toThrow(/Destination server is missing/i);
  });

  test('local file still resolves without waiting on peer recall', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-restore-'));
    const file = path.join(dir, 'dump.sql.gz');
    await fs.writeFile(file, 'sql');
    try {
      const result = await resolveLocalRestoreArtifact({
        artifactPath: file,
        destinationKind: 'local',
        decrypt: false,
      });
      expect(result.localPath).toBe(file);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('mailbox peer throws PeerRecallPendingError instead of waiting', async () => {
    let waited = false;
    mock.module('@/lib/peer/recall', () => ({
      ...recall,
      ensureRecall: async () => ({ id: 'rec-wait', status: 'pending' }),
      waitForRecall: async () => {
        waited = true;
        throw new Error('waitForRecall should not be called');
      },
      consumeRecallArtifact: async () => {},
    }));

    try {
      await resolveLocalRestoreArtifact({
        artifactPath: 'peer://peer1/objects/foo.tar.gz',
        destinationKind: 'peer',
        destinationPeer: { id: 'peer1', name: 'bro', status: 'active', transport: 'mailbox' } as never,
        decrypt: false,
      });
      throw new Error('expected PeerRecallPendingError');
    } catch (error) {
      expect(error).toBeInstanceOf(PeerRecallPendingError);
      expect((error as PeerRecallPendingError).recallId).toBe('rec-wait');
      expect((error as Error).message).toBe(PEER_RECALL_WAITING_MESSAGE);
      expect(waited).toBe(false);
    } finally {
      // Restore the real module for the rest of this file and later files.
      mock.module('@/lib/peer/recall', () => recall);
    }
  });

  test('rejects a revoked peer when neither staging nor a ready recall has the bytes', async () => {
    // The mailbox path asks the peer for the object before it can conclude the
    // pairing is revoked; stage a pending recall as that answer.
    mock.module('@/lib/peer/recall', () => ({
      ...recall,
      ensureRecall: async () => ({ id: 'rec-none', status: 'pending' }),
      consumeRecallArtifact: async () => {},
    }));
    try {
      await expect(
        resolveLocalRestoreArtifact({
          artifactPath: 'peer://peer1/foo.tar.gz',
          destinationKind: 'peer',
          destinationPeer: {
            id: 'peer1',
            name: 'bro',
            status: 'revoked',
            transport: 'mailbox',
          } as never,
          decrypt: false,
        })
      ).rejects.toThrow(/revoked; re-pair/i);
    } finally {
      mock.module('@/lib/peer/recall', () => recall);
    }
  });

  test('mailbox peer restore fails clearly when retention already removed the blob', async () => {
    historyFixture = {
      id: 'h-removed',
      status: 'success',
      artifactPath: 'peer://peer1/foo.tar.gz.age',
      artifactRemoved: true,
      backupConfig: null,
    };

    await expect(
      resolveLocalRestoreArtifact({
        artifactPath: 'peer://peer1/foo.tar.gz.age',
        destinationKind: 'peer',
        destinationPeer: { id: 'peer1', name: 'bro', status: 'active', transport: 'mailbox' } as never,
        historyId: 'h-removed',
        decrypt: false,
      })
    ).rejects.toThrow(/artifact removed by retention/i);
  });
});

describe('restoreDockerVolumeBackup guards', () => {
  test('throws when history entry is missing', async () => {
    historyFixture = null;
    await expect(restoreDockerVolumeBackup('missing')).rejects.toThrow(
      /history entry not found/i
    );
  });

  test('throws when status is not success', async () => {
    historyFixture = {
      id: 'h1',
      status: 'failed',
      artifactPath: '/tmp/x.tar.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: { id: 's1', host: 'h', port: 22, username: 'u' },
      },
    };
    await expect(restoreDockerVolumeBackup('h1')).rejects.toThrow(
      /Only successful backups/i
    );
  });

  test('throws when sourceType is not docker_volume', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.tar.gz',
      backupConfig: {
        sourceType: 'path',
        sourcePath: '/data',
        destinationKind: 'local',
        server: { id: 's1', host: 'h', port: 22, username: 'u' },
      },
    };
    await expect(restoreDockerVolumeBackup('h1')).rejects.toThrow(
      /Docker volume backups/i
    );
  });

  test('local docker volume restore does not require a source server', async () => {
    historyFixture = {
      id: 'h-local-vol',
      status: 'success',
      artifactPath: '/tmp/lazybackup-does-not-exist-vol.tar.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourceKind: 'local',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: null,
      },
    };
    await expect(
      restoreDockerVolumeBackup('h-local-vol', { confirm: true })
    ).rejects.toThrow(/not found on disk/i);
  });

  test('refuses an unsafe volume archive before touching docker', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-unsafe-vol-'));
    const archivePath = path.join(dir, 'unsafe.tar.gz');
    const archive = pack();
    const writing = pipeline(archive, createGzip(), createWriteStream(archivePath));
    archive.entry({ name: '/etc/passwd', type: 'file' }, 'x');
    archive.finalize();
    await writing;

    try {
      historyFixture = {
        id: 'h-unsafe-vol',
        status: 'success',
        artifactPath: archivePath,
        backupConfig: {
          sourceType: 'docker_volume',
          sourceKind: 'local',
          sourcePath: 'vol',
          destinationKind: 'local',
          server: null,
        },
      };
      await expect(
        restoreDockerVolumeBackup('h-unsafe-vol', { confirm: true })
      ).rejects.toThrow(/Refusing to restore Docker volume.*absolute/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('throws when artifactPath is missing', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: null,
      backupConfig: {
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: { id: 's1', host: 'h', port: 22, username: 'u' },
      },
    };
    await expect(restoreDockerVolumeBackup('h1')).rejects.toThrow(
      /no stored artifact path/i
    );
  });

  test('requires confirm=true before restoring', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.tar.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: { id: 's1', host: 'h', port: 22, username: 'u' },
      },
    };
    await expect(restoreDockerVolumeBackup('h1', { volumeName: 'vol' })).rejects.toThrow(
      /confirm=true/i
    );
  });

  test('requires allowRetarget to change volume', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.tar.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: { id: 's1', host: 'h', port: 22, username: 'u' },
      },
    };
    await expect(
      restoreDockerVolumeBackup('h1', { confirm: true, volumeName: 'other' })
    ).rejects.toThrow(/allowRetarget/i);
  });

  test('requires allowRetarget to restore onto a different server', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.tar.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourceKind: 'server',
        sourcePath: 'vol',
        destinationKind: 'local',
        serverId: 's1',
        server: { id: 's1', host: 'h', port: 22, username: 'u', authType: 'key' },
      },
    };
    await expect(
      restoreDockerVolumeBackup('h1', {
        confirm: true,
        targetServerId: 's2',
      })
    ).rejects.toThrow(/allowRetarget/i);
  });
});

describe('restoreDatabaseBackup guards', () => {
  test('throws when history entry is missing', async () => {
    historyFixture = null;
    await expect(restoreDatabaseBackup('missing')).rejects.toThrow(
      /history entry not found/i
    );
  });

  test('throws when sourceType is not database', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.sql.gz',
      backupConfig: {
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        destinationKind: 'local',
        server: null,
      },
    };
    await expect(restoreDatabaseBackup('h1')).rejects.toThrow(/database backups/i);
  });

  test('requires allowRetarget to restore a database onto a different server', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x.sql.gz',
      backupConfig: {
        sourceType: 'database',
        sourceKind: 'server',
        sourcePath: 'app',
        destinationKind: 'local',
        serverId: 's1',
        server: { id: 's1', host: 'h', port: 22, username: 'u', authType: 'key' },
      },
    };
    await expect(
      restoreDatabaseBackup('h1', { confirm: true, targetServerId: 's2' })
    ).rejects.toThrow(/allowRetarget/i);
  });

  test('a legacy SQL dump cannot be restored with a live SQLite config', async () => {
    historyFixture = {
      id: 'h-engine',
      status: 'success',
      artifactPath: '/tmp/app.sql.gz',
      configSnapshot: null,
      backupConfig: {
        sourceType: 'database',
        sourceKind: 'local',
        sourcePath: '/tmp/target.db',
        dbEngine: 'sqlite',
        dbClient: 'native',
        dbUser: 'sqlite',
        destinationKind: 'local',
        destinationPath: '/backups/app',
      },
    };
    await expect(
      restoreDatabaseBackup('h-engine', { confirm: true })
    ).rejects.toThrow(/cannot be restored with the live database settings/i);
  });

  test('a legacy SQLite snapshot cannot be restored with a live server config', async () => {
    historyFixture = {
      id: 'h-engine-2',
      status: 'success',
      artifactPath: '/tmp/app.sqlite.gz',
      configSnapshot: null,
      backupConfig: {
        sourceType: 'database',
        sourceKind: 'local',
        sourcePath: 'appdb',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbUser: 'postgres',
        destinationKind: 'local',
        destinationPath: '/backups/app',
      },
    };
    await expect(
      restoreDatabaseBackup('h-engine-2', { confirm: true })
    ).rejects.toThrow(/cannot be restored with the live database settings/i);
  });

  test('applies databaseTarget/createDatabase, logs creation and never the password', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-db-target-'));
    const previousPath = process.env.PATH;
    try {
      const artifact = path.join(dir, 'app.sql.gz');
      await fs.writeFile(
        artifact,
        gzipSync("CREATE TABLE t (v text);\nINSERT INTO t VALUES ('x');\n")
      );
      const callsLog = path.join(dir, 'calls.log');
      const loadedFile = path.join(dir, 'loaded.sql');
      const script = `#!/bin/sh
case "$*" in
  *" -c "*) printf '%s\\n' "$*" >> '${callsLog}'; exit 0;;
esac
cat > '${loadedFile}'
`;
      await fs.writeFile(path.join(dir, 'psql'), script, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
      historyFixture = {
        id: 'h-db-target',
        status: 'success',
        artifactPath: artifact,
        configSnapshot: null,
        backupConfig: {
          sourceType: 'database',
          sourceKind: 'local',
          sourcePath: 'app',
          dbEngine: 'postgres',
          dbClient: 'native',
          dbHost: '127.0.0.1',
          dbPort: 5432,
          dbUser: 'app',
          dbPassword: 'old-saved-password',
          destinationKind: 'local',
          destinationPath: path.join(dir, 'backups'),
        },
      };
      const options = {
        confirm: true,
        databaseName: 'app',
        createDatabase: true,
        databaseTarget: {
          host: 'db2',
          port: 5433,
          user: 'newuser',
          password: 'new-target-password',
        },
      };
      await expect(
        restoreDatabaseBackup('h-db-target', options)
      ).rejects.toThrow(/allowRetarget/i);

      const result = await restoreDatabaseBackup('h-db-target', {
        ...options,
        allowRetarget: true,
      });
      expect(result.database).toBe('app');
      expect(result.log).toContain('Connection: newuser@db2:5433 (native)');
      expect(result.log).toContain('Created database "app" on the target.');
      expect(result.log).not.toContain('new-target-password');
      expect(result.log).not.toContain('old-saved-password');
      expect(await fs.readFile(callsLog, 'utf8')).toContain(
        'CREATE DATABASE "app"'
      );
      expect(await fs.readFile(loadedFile, 'utf8')).toContain('CREATE TABLE t');
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveLocalPathRestoreTree', () => {
  test('returns directory artifact as tree', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-tree-'));
    await fs.writeFile(path.join(dir, 'hello.txt'), 'hi');
    try {
      const result = await resolveLocalPathRestoreTree({
        artifactPath: dir,
        destinationKind: 'local',
      });
      expect(result.treePath).toBe(dir);
      expect(result.tempDir).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('extracts local tar.gz into a tree', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-tar-'));
    const src = path.join(root, 'app');
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, 'a.txt'), 'a');
    const archive = path.join(root, 'app.tar.gz');
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    await promisify(execFile)('tar', ['-czf', archive, '-C', root, 'app']);
    try {
      const result = await resolveLocalPathRestoreTree({
        artifactPath: archive,
        destinationKind: 'local',
      });
      expect(result.tempDir).toBeTruthy();
      const restored = await fs.readFile(path.join(result.treePath, 'a.txt'), 'utf8');
      expect(restored).toBe('a');
      if (result.tempDir) {
        await fs.rm(result.tempDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('skips escaping and absolute symlinks instead of failing extraction', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-tar-'));
    const src = path.join(root, 'app');
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, 'a.txt'), 'a');
    await fs.symlink('../../outside', path.join(src, 'escape'));
    await fs.symlink('/etc/hostname', path.join(src, 'absolute'));
    const archive = path.join(root, 'unsafe.tar.gz');
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    await promisify(execFile)('tar', ['-czf', archive, '-C', root, 'app']);
    try {
      const result = await resolveLocalPathRestoreTree({
        artifactPath: archive,
        destinationKind: 'local',
      });
      expect(result.tempDir).toBeTruthy();
      const names = await fs.readdir(result.treePath);
      expect(names.sort()).toEqual(['a.txt']);
      expect(await fs.readFile(path.join(result.treePath, 'a.txt'), 'utf8')).toBe('a');
      if (result.tempDir) {
        await fs.rm(result.tempDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('still rejects an archive with an absolute member path', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-tar-'));
    const archive = path.join(root, 'bad.tar.gz');
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const { createWriteStream } = await import('fs');
    const { pack } = await import('tar-stream');
    const { createGzip } = await import('zlib');
    const { pipeline } = await import('stream/promises');
    const tar = pack();
    const writing = pipeline(tar, createGzip(), createWriteStream(archive));
    tar.entry({ type: 'file', name: '../outside' }, 'bad');
    tar.finalize();
    await writing;
    try {
      await expect(
        resolveLocalPathRestoreTree({ artifactPath: archive, destinationKind: 'local' })
      ).rejects.toThrow(/unsafe|traversal/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('restorePathBackup guards and local restore', () => {
  test('throws when history entry is missing', async () => {
    historyFixture = null;
    await expect(restorePathBackup('missing', { confirm: true })).rejects.toThrow(
      /history entry not found/i
    );
  });

  test('throws without confirm', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x',
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: '/tmp/dest',
        destinationKind: 'local',
      },
    };
    await expect(restorePathBackup('h1')).rejects.toThrow(/confirm=true/i);
  });

  test('requires allowRetarget to restore a path onto a different server', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x',
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'server',
        sourcePath: '/data',
        destinationKind: 'local',
        serverId: 's1',
        server: { id: 's1', host: 'h', port: 22, username: 'u', authType: 'key' },
      },
    };
    await expect(
      restorePathBackup('h1', { confirm: true, targetServerId: 's2' })
    ).rejects.toThrow(/allowRetarget/i);
  });

  test('throws when sourceType is not path', async () => {
    historyFixture = {
      id: 'h1',
      status: 'success',
      artifactPath: '/tmp/x',
      backupConfig: {
        sourceType: 'database',
        sourcePath: 'db',
        destinationKind: 'local',
      },
    };
    await expect(restorePathBackup('h1', { confirm: true })).rejects.toThrow(
      /only for path/i
    );
  });

  test('reports retention instead of a missing artifact', async () => {
    historyFixture = {
      id: 'h-removed',
      status: 'success',
      artifactPath: '/tmp/removed-by-retention',
      artifactRemoved: true,
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: '/tmp/dest',
        destinationKind: 'local',
      },
    };

    await expect(restorePathBackup('h-removed', { confirm: true })).rejects.toThrow(
      /artifact removed by retention/i
    );
  });

  test('restores local directory tree onto another local path', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-restore-'));
    const artifact = path.join(root, 'artifact');
    const target = path.join(root, 'target');
    await fs.mkdir(artifact);
    await fs.writeFile(path.join(artifact, 'file.txt'), 'payload');
    historyFixture = {
      id: 'h-path',
      status: 'success',
      artifactPath: artifact,
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: target,
        destinationKind: 'local',
      },
    };
    try {
      const result = await restorePathBackup('h-path', { confirm: true });
      expect(result.targetPath).toBe(target);
      const body = await fs.readFile(path.join(target, 'file.txt'), 'utf8');
      expect(body).toBe('payload');
      expect(result.log).toMatch(/Restore completed successfully/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('preserveMetadata in the run snapshot keeps hard links and xattrs on restore', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-meta-restore-'));
    const artifact = path.join(root, 'artifact');
    const target = path.join(root, 'target');
    await fs.mkdir(artifact);
    const file = path.join(artifact, 'data.txt');
    await fs.writeFile(file, 'restore metadata payload');
    await fs.link(file, path.join(artifact, 'data-hardlink.txt'));
    const setXattr = spawnSync('setfattr', [
      '-n',
      'user.lazybackup-restore-test',
      '-v',
      'restored',
      file,
    ]);
    const xattrSupported = setXattr.status === 0;
    const snapshot = buildRestoreSnapshot({
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: target,
      destinationKind: 'local',
      destinationPath: path.join(root, 'backups'),
      preserveMetadata: true,
    });
    historyFixture = {
      id: 'h-meta-restore',
      status: 'success',
      artifactPath: artifact,
      configSnapshot: JSON.stringify(snapshot),
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: target,
        destinationKind: 'local',
        destinationPath: path.join(root, 'backups'),
      },
    };
    try {
      await restorePathBackup('h-meta-restore', { confirm: true });
      const restored = path.join(target, 'data.txt');
      const hardlink = path.join(target, 'data-hardlink.txt');
      const restoredStat = await fs.stat(restored);
      const linkStat = await fs.stat(hardlink);
      expect(linkStat.ino).toBe(restoredStat.ino);
      expect(restoredStat.nlink).toBeGreaterThanOrEqual(2);
      if (xattrSupported) {
        const value = spawnSync('getfattr', [
          '--only-values',
          '-n',
          'user.lazybackup-restore-test',
          restored,
        ]);
        expect(value.status).toBe(0);
        expect(value.stdout.toString().trim()).toBe('restored');
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('uses the run snapshot, not a later-edited source path', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-snapshot-'));
    const artifact = path.join(root, 'artifact');
    const originalTarget = path.join(root, 'srv-app');
    const editedTarget = path.join(root, 'srv-app-v2');
    await fs.mkdir(artifact);
    await fs.writeFile(path.join(artifact, 'file.txt'), 'snapshot payload');

    const snapshot = buildRestoreSnapshot({
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: originalTarget,
      destinationKind: 'local',
      destinationPath: path.join(root, 'backups'),
    });

    historyFixture = {
      id: 'h-snapshot',
      status: 'success',
      artifactPath: artifact,
      configSnapshot: JSON.stringify(snapshot),
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        // Edited after the run: the live source now points somewhere else.
        sourcePath: editedTarget,
        destinationKind: 'local',
        destinationPath: path.join(root, 'backups'),
      },
    };

    try {
      const result = await restorePathBackup('h-snapshot', { confirm: true });
      expect(result.targetPath).toBe(originalTarget);
      expect(
        await fs.readFile(path.join(originalTarget, 'file.txt'), 'utf8')
      ).toBe('snapshot payload');
      await expect(fs.stat(editedTarget)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('uses the snapshotted destination when the live destination changed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-snapshot-dest-'));
    const artifact = path.join(root, 'artifact');
    const target = path.join(root, 'target');
    await fs.mkdir(artifact);
    await fs.writeFile(path.join(artifact, 'file.txt'), 'payload');

    const snapshot = buildRestoreSnapshot({
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: target,
      destinationKind: 'local',
      destinationPath: path.join(root, 'backups'),
    });
    historyFixture = {
      id: 'h-snapshot-dest',
      status: 'success',
      artifactPath: artifact,
      configSnapshot: JSON.stringify(snapshot),
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: target,
        // Edited after the run to point at S3; the artifact is still local.
        destinationKind: 's3',
        destinationS3ProfileId: 'missing-profile',
        destinationPath: 'backups/app',
      },
    };

    try {
      const result = await restorePathBackup('h-snapshot-dest', { confirm: true });
      expect(result.targetPath).toBe(target);
      expect(await fs.readFile(path.join(target, 'file.txt'), 'utf8')).toBe('payload');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('explicit target + allowRetarget still overrides the snapshot', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-snapshot-retarget-'));
    const artifact = path.join(root, 'artifact');
    const originalTarget = path.join(root, 'original');
    const retarget = path.join(root, 'elsewhere');
    await fs.mkdir(artifact);
    await fs.writeFile(path.join(artifact, 'file.txt'), 'payload');

    const snapshot = buildRestoreSnapshot({
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: originalTarget,
      destinationKind: 'local',
      destinationPath: path.join(root, 'backups'),
    });
    historyFixture = {
      id: 'h-snapshot-retarget',
      status: 'success',
      artifactPath: artifact,
      configSnapshot: JSON.stringify(snapshot),
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'local',
        sourcePath: originalTarget,
        destinationKind: 'local',
        destinationPath: path.join(root, 'backups'),
      },
    };

    try {
      await expect(
        restorePathBackup('h-snapshot-retarget', {
          confirm: true,
          targetPath: retarget,
        })
      ).rejects.toThrow(/allowRetarget/i);

      const result = await restorePathBackup('h-snapshot-retarget', {
        confirm: true,
        targetPath: retarget,
        allowRetarget: true,
      });
      expect(result.targetPath).toBe(retarget);
      expect(await fs.readFile(path.join(retarget, 'file.txt'), 'utf8')).toBe(
        'payload'
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

import { describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { createGzip } from 'zlib';
import { createClient } from '@libsql/client';
import { pack } from 'tar-stream';
import { encryptFileWithPassphrase } from '@/lib/crypto/age';
import { applyPendingInstanceRestore, pendingRestorePaths } from './apply-pending';
import { assertSafeInstanceArchive } from './archive';
import { RecoveryError } from './errors';
import { stageInstanceRestoreFromArchive } from './stage';

const execFileAsync = promisify(execFile);
const PASSPHRASE = 'correct horse battery staple';

async function makeValidSqliteBytes(): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-stage-sql-'));
  const file = path.join(dir, 'seed.db');
  const client = createClient({ url: `file:${file}` });
  try {
    await client.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)');
    await client.execute("INSERT INTO t (value) VALUES ('restored')");
  } finally {
    client.close();
  }
  const bytes = await fs.readFile(file);
  await fs.rm(dir, { recursive: true, force: true });
  return bytes;
}

const SQLITE_BYTES = await makeValidSqliteBytes();

/** Build a bundle like lib/backup/instance-export.ts, then wrap it with a passphrase. */
async function buildEncryptedArchive(
  root: string,
  options: { manifest?: unknown; dbBytes?: Buffer } = {}
): Promise<string> {
  const bundle = path.join(root, 'bundle');
  await fs.mkdir(bundle, { recursive: true });
  await fs.writeFile(path.join(bundle, 'data.db'), options.dbBytes ?? SQLITE_BYTES);
  await fs.writeFile(path.join(bundle, 'age-vault.json'), '{"keys":[]}');
  await fs.writeFile(path.join(bundle, 'ssh-keys.json'), '[]');
  await fs.writeFile(
    path.join(bundle, 'manifest.json'),
    JSON.stringify(options.manifest ?? { format: 'lazybackup-instance-v1', createdAt: '2026-01-01T00:00:00Z' })
  );
  const tarPath = path.join(root, 'lazybackup-instance-test.tar.gz');
  await execFileAsync('tar', ['-czf', tarPath, '-C', bundle, '.']);
  const encPath = `${tarPath}.age`;
  await encryptFileWithPassphrase(tarPath, encPath, PASSPHRASE);
  return encPath;
}

/** Plain (not passphrase-wrapped) instance archive, as a local destination stores it. */
async function buildPlainArchive(
  root: string,
  options: { manifest?: unknown; dbBytes?: Buffer } = {}
): Promise<string> {
  const bundle = path.join(root, 'bundle');
  await fs.mkdir(bundle, { recursive: true });
  await fs.writeFile(path.join(bundle, 'data.db'), options.dbBytes ?? SQLITE_BYTES);
  await fs.writeFile(path.join(bundle, 'age-vault.json'), '{"keys":[]}');
  await fs.writeFile(path.join(bundle, 'ssh-keys.json'), '[]');
  await fs.writeFile(
    path.join(bundle, 'manifest.json'),
    JSON.stringify(options.manifest ?? { format: 'lazybackup-instance-v1', schemaVersion: 1 })
  );
  const tarPath = path.join(root, 'lazybackup-instance-plain.tar.gz');
  await execFileAsync('tar', ['-czf', tarPath, '-C', bundle, '.']);
  return tarPath;
}

async function sandbox() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-stage-restore-'));
  return { root, dbPath: path.join(root, 'live', 'data.db'), workDir: path.join(root, 'live', 'recovery-tmp') };
}

describe('stageInstanceRestoreFromArchive', () => {
  test('stages a valid archive and the restore applies on next start', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.writeFile(dbPath, 'live-db');
      const encryptedArchivePath = await buildEncryptedArchive(root);

      const marker = await stageInstanceRestoreFromArchive({
        encryptedArchivePath,
        passphrase: PASSPHRASE,
        dbPath,
        workDir,
        fromPeerId: 'peer-1',
        objectKey: 'peer-inbox/lazybackup-instance-test.tar.gz.age',
      });
      expect(marker.fromPeerId).toBe('peer-1');

      // Live database is untouched until the swap.
      expect(await fs.readFile(dbPath, 'utf8')).toBe('live-db');
      const { pending, marker: markerPath } = pendingRestorePaths(dbPath);
      expect(Buffer.compare(await fs.readFile(pending), SQLITE_BYTES)).toBe(0);
      expect((await fs.stat(pending)).mode & 0o777).toBe(0o600);
      await fs.access(markerPath);

      // No scratch directories left behind.
      expect(await fs.readdir(workDir)).toEqual([]);

      const applied = await applyPendingInstanceRestore(dbPath);
      expect(applied.applied).toBe(true);
      expect(Buffer.compare(await fs.readFile(dbPath), SQLITE_BYTES)).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('wrong passphrase fails with a clear 400 and stages nothing', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const encryptedArchivePath = await buildEncryptedArchive(root);

      const error = await stageInstanceRestoreFromArchive({
        encryptedArchivePath,
        passphrase: 'not the passphrase',
        dbPath,
        workDir,
        fromPeerId: 'peer-1',
        objectKey: 'k',
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as RecoveryError).status).toBe(400);
      expect((error as Error).message).toContain('passphrase');
      await expect(fs.access(pendingRestorePaths(dbPath).marker)).rejects.toThrow();
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects a manifest with the wrong format', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const encryptedArchivePath = await buildEncryptedArchive(root, { manifest: { format: 'other' } });
      await expect(
        stageInstanceRestoreFromArchive({
          encryptedArchivePath,
          passphrase: PASSPHRASE,
          dbPath,
          workDir,
          fromPeerId: 'peer-1',
          objectKey: 'k',
        })
      ).rejects.toThrow('not a LazyBackup instance backup');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects a database that is not SQLite', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const encryptedArchivePath = await buildEncryptedArchive(root, {
        dbBytes: Buffer.from('plain text, not sqlite'),
      });
      await expect(
        stageInstanceRestoreFromArchive({
          encryptedArchivePath,
          passphrase: PASSPHRASE,
          dbPath,
          workDir,
          fromPeerId: 'peer-1',
          objectKey: 'k',
        })
      ).rejects.toThrow('valid LazyBackup database');
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('stages a plain .tar.gz archive without a passphrase', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.writeFile(dbPath, 'live-db');
      const archivePath = await buildPlainArchive(root);

      const marker = await stageInstanceRestoreFromArchive({
        encryptedArchivePath: archivePath,
        passphrase: '',
        dbPath,
        workDir,
        fromPeerId: '',
        objectKey: 'lazybackup-instance-plain.tar.gz',
        source: 'upload',
      });
      expect(marker.source).toBe('upload');
      const { pending } = pendingRestorePaths(dbPath);
      expect(Buffer.compare(await fs.readFile(pending), SQLITE_BYTES)).toBe(0);
      // The source archive is not deleted or modified.
      await fs.access(archivePath);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects an archive from a newer schema with advice and stages nothing', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const archivePath = await buildPlainArchive(root, {
        manifest: { format: 'lazybackup-instance-v1', schemaVersion: 999 },
      });
      const error = await stageInstanceRestoreFromArchive({
        encryptedArchivePath: archivePath,
        passphrase: '',
        dbPath,
        workDir,
        fromPeerId: '',
        objectKey: 'lazybackup-instance-newer.tar.gz',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as Error).message).toContain('newer LazyBackup version');
      expect((error as Error).message).toContain('Update LazyBackup');
      await expect(fs.access(pendingRestorePaths(dbPath).marker)).rejects.toThrow();
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a damaged archive gives a clear message and stages nothing', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const broken = path.join(root, 'lazybackup-instance-broken.tar.gz');
      await fs.writeFile(broken, 'this is not a gzip tar archive');
      const error = await stageInstanceRestoreFromArchive({
        encryptedArchivePath: broken,
        passphrase: '',
        dbPath,
        workDir,
        fromPeerId: '',
        objectKey: 'lazybackup-instance-broken.tar.gz',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as Error).message).toContain('damaged');
      expect((error as Error).message).toContain('Download it again');
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects a corrupted SQLite database and stages nothing', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const damaged = Buffer.concat([
        SQLITE_BYTES.subarray(0, 100),
        Buffer.alloc(SQLITE_BYTES.length - 100, 0xff),
      ]);
      const archivePath = await buildPlainArchive(root, { dbBytes: damaged });
      const error = await stageInstanceRestoreFromArchive({
        encryptedArchivePath: archivePath,
        passphrase: '',
        dbPath,
        workDir,
        fromPeerId: '',
        objectKey: 'lazybackup-instance-damaged.tar.gz',
        source: 'upload',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as Error).message).toContain('damaged');
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
      await expect(fs.access(pendingRestorePaths(dbPath).marker)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('refuses to extract an archive larger than free disk space allows', async () => {
    const { root, dbPath, workDir } = await sandbox();
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const archivePath = await buildPlainArchive(root);
      const error = await stageInstanceRestoreFromArchive({
        encryptedArchivePath: archivePath,
        passphrase: '',
        dbPath,
        workDir,
        fromPeerId: '',
        objectKey: 'lazybackup-instance-plain.tar.gz',
        source: 'upload',
        statfn: async () => ({ bavail: 1024, bsize: 1, blocks: 2048 }) as never,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as RecoveryError).status).toBe(507);
      expect((error as Error).message).toContain('Not enough free disk space');
      await expect(fs.access(pendingRestorePaths(dbPath).pending)).rejects.toThrow();
      await expect(fs.access(pendingRestorePaths(dbPath).marker)).rejects.toThrow();
      expect(await fs.readdir(workDir)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('assertSafeInstanceArchive', () => {
  test('rejects parent-directory entries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-traversal-'));
    try {
      const tarPath = await buildPlainTar(root, 'manifest.json', '../escaped.json');
      await expect(assertSafeInstanceArchive(tarPath)).rejects.toThrow('parent-directory');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects a traversal entry that hides behind an allowed member name', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-traversal-db-'));
    try {
      const tarPath = await buildPlainTar(root, 'data.db', '../data.db');
      await expect(assertSafeInstanceArchive(tarPath)).rejects.toThrow('parent-directory');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects members outside the instance bundle layout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-member-'));
    try {
      const tarPath = await buildPlainTar(root, 'manifest.json', 'evil.sh');
      await expect(assertSafeInstanceArchive(tarPath)).rejects.toThrow('Unexpected file');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects duplicate file entries such as two data.db members', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-duplicate-'));
    try {
      const bundle = path.join(root, 'bundle');
      await fs.mkdir(bundle);
      await fs.writeFile(path.join(bundle, 'manifest.json'), '{}');
      const tarPath = path.join(root, 'dup.tar.gz');
      const archive = pack();
      const writing = pipeline(archive, createGzip(), createWriteStream(tarPath));
      archive.entry({ name: './data.db' }, Buffer.from('first'));
      archive.entry({ name: './data.db' }, Buffer.from('second'));
      archive.finalize();
      await writing;
      await expect(assertSafeInstanceArchive(tarPath)).rejects.toThrow('duplicate entries');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('accepts the instance bundle layout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-ok-'));
    try {
      const bundle = path.join(root, 'bundle');
      await fs.mkdir(bundle);
      for (const name of ['data.db', 'age-vault.json', 'ssh-keys.json', 'manifest.json']) {
        await fs.writeFile(path.join(bundle, name), '{}');
      }
      const tarPath = path.join(root, 'ok.tar.gz');
      await execFileAsync('tar', ['-czf', tarPath, '-C', bundle, '.']);
      expect(await assertSafeInstanceArchive(tarPath)).toEqual(
        expect.arrayContaining(['data.db', 'manifest.json'])
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * A gzipped tar holding one entry named `to` (simulates a hostile archive).
 * Built with tar-stream: BusyBox tar on Alpine has no GNU `--transform`.
 */
async function buildPlainTar(root: string, _from: string, to: string): Promise<string> {
  const tarPath = path.join(root, 'bad.tar.gz');
  const archive = pack();
  const writing = pipeline(archive, createGzip(), createWriteStream(tarPath));
  archive.entry({ name: `./${to}`, type: 'file' }, '{}');
  archive.finalize();
  await writing;
  return tarPath;
}

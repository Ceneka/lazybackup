import { describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { encryptFileWithPassphrase } from '@/lib/crypto/age';
import { applyPendingInstanceRestore, pendingRestorePaths } from './apply-pending';
import { assertSafeInstanceArchive } from './archive';
import { RecoveryError } from './errors';
import { stageInstanceRestoreFromArchive } from './stage';

const execFileAsync = promisify(execFile);
const PASSPHRASE = 'correct horse battery staple';
const SQLITE_BYTES = Buffer.concat([Buffer.from('SQLite format 3\0', 'utf8'), Buffer.from('restored-payload')]);

/** Build a bundle like lib/backup/instance-export.ts, then wrap it with a passphrase. */
async function buildEncryptedArchive(
  root: string,
  options: { transform?: string; manifest?: unknown; dbBytes?: Buffer } = {}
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
  const args = ['-czf', tarPath, '-C', bundle];
  if (options.transform) args.push(`--transform=${options.transform}`);
  args.push('.');
  await execFileAsync('tar', args);
  const encPath = `${tarPath}.age`;
  await encryptFileWithPassphrase(tarPath, encPath, PASSPHRASE);
  return encPath;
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

  test('rejects members outside the instance bundle layout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-member-'));
    try {
      const tarPath = await buildPlainTar(root, 'manifest.json', 'evil.sh');
      await expect(assertSafeInstanceArchive(tarPath)).rejects.toThrow('Unexpected file');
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

/** A tar with one bundle file renamed by GNU tar --transform (simulates a hostile archive). */
async function buildPlainTar(root: string, from: string, to: string): Promise<string> {
  const bundle = path.join(root, 'bundle');
  await fs.mkdir(bundle, { recursive: true });
  await fs.writeFile(path.join(bundle, from), '{}');
  const tarPath = path.join(root, 'bad.tar.gz');
  await execFileAsync('tar', [
    '-czf',
    tarPath,
    '-C',
    bundle,
    `--transform=s|^\\./${from.replace(/\./g, '\\.')}$|${to}|`,
    '.',
  ]);
  return tarPath;
}

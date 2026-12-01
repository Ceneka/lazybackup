import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { decryptFileWithPassphrase } from '@/lib/crypto/age';
import { RecoveryError } from './errors';

const execFileAsync = promisify(execFile);

/** Members an instance meta-backup may contain (see lib/backup/instance-export.ts). */
export const INSTANCE_ARCHIVE_MEMBERS = new Set([
  'data.db',
  'data.db-wal',
  'data.db-shm',
  'age-vault.json',
  'ssh-keys.json',
  'manifest.json',
]);

export const INSTANCE_FORMAT = 'lazybackup-instance-v1';
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'utf8');

/**
 * Reject archives that could write outside the extraction directory or carry
 * links. Listing happens before any extraction.
 */
export async function assertSafeInstanceArchive(archivePath: string): Promise<string[]> {
  const names = await listTar(archivePath, ['-tzf']);
  const types = await listTar(archivePath, ['-tvzf']);
  if (names.length !== types.length) {
    throw new RecoveryError('The archive listing is inconsistent; refusing to extract.');
  }

  const members: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const raw = names[i]!;
    const type = types[i]!.charAt(0);
    if (type !== '-' && type !== 'd') {
      throw new RecoveryError('The archive contains links or special files; refusing to extract.');
    }
    if (raw.startsWith('/') || raw.includes('\\')) {
      throw new RecoveryError('The archive contains an absolute path; refusing to extract.');
    }
    const segments = raw.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.some((segment) => segment === '..')) {
      throw new RecoveryError('The archive contains a parent-directory path; refusing to extract.');
    }
    if (segments.length === 0) continue; // "./" root entry
    if (segments.length !== 1) {
      // Only flat members are produced by the exporter.
      if (type === 'd') continue;
      throw new RecoveryError('The archive has an unexpected layout; refusing to extract.');
    }
    const name = segments[0]!;
    if (type === 'd') continue;
    if (!INSTANCE_ARCHIVE_MEMBERS.has(name)) {
      throw new RecoveryError(`Unexpected file in archive: ${name}`);
    }
    members.push(name);
  }
  return members;
}

async function listTar(archivePath: string, flags: string[]): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('tar', [...flags, archivePath], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.split('\n').filter((line) => line.length > 0);
  } catch {
    throw new RecoveryError('The archive is not a readable tar.gz.');
  }
}

/** Decrypt the passphrase-wrapped archive into `outPath` (owner-only). */
export async function decryptInstanceArchive(
  encryptedPath: string,
  outPath: string,
  passphrase: string
): Promise<void> {
  try {
    await decryptFileWithPassphrase(encryptedPath, outPath, passphrase);
  } catch {
    throw new RecoveryError(
      'Could not open the archive. Check the archive passphrase and try again.'
    );
  }
}

export type InstanceManifest = { format: string; createdAt?: string };

export async function readInstanceManifest(extractDir: string): Promise<InstanceManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(extractDir, 'manifest.json'), 'utf8'));
  } catch {
    throw new RecoveryError('The archive has no readable manifest.');
  }
  const manifest = parsed as Partial<InstanceManifest>;
  if (!manifest || manifest.format !== INSTANCE_FORMAT) {
    throw new RecoveryError('This archive is not a LazyBackup instance backup.');
  }
  return { format: manifest.format, createdAt: manifest.createdAt };
}

export async function assertSqliteFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r');
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead !== SQLITE_HEADER.length || !head.equals(SQLITE_HEADER)) {
      throw new RecoveryError('The archive does not contain a valid LazyBackup database.');
    }
  } finally {
    await handle.close();
  }
}

export async function extractInstanceArchive(archivePath: string, outDir: string): Promise<void> {
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 });
  // Names were validated by assertSafeInstanceArchive; GNU tar still gets
  // safe flags so ownership and modes from the archive are ignored.
  await execFileAsync(
    'tar',
    ['-xzf', archivePath, '-C', outDir, '--no-same-owner', '--no-same-permissions'],
    { maxBuffer: 16 * 1024 * 1024 }
  ).catch(() => {
    throw new RecoveryError('The archive could not be extracted.');
  });
}

import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { readTarGzMembers, type TarMember } from '@/lib/backup/archive-safety';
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
/**
 * Database schema written into instance archives. Bump it only when a newer
 * app's database cannot be opened by this version; older archives have no
 * `schemaVersion` and stay accepted.
 */
export const INSTANCE_ARCHIVE_SCHEMA_VERSION = 1;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'utf8');

/**
 * Reject archives that could write outside the extraction directory or carry
 * links. Listing happens before any extraction.
 */
export async function assertSafeInstanceArchive(archivePath: string): Promise<string[]> {
  // Read raw tar headers instead of `tar -t`: BusyBox tar (the Alpine image)
  // prints "../x" as "x", which would hide a traversal attempt from this check.
  let entries: TarMember[];
  try {
    entries = await readTarGzMembers(archivePath);
  } catch {
    throw new RecoveryError(
      'The file is damaged or not a readable .tar.gz archive. Download it again or choose another file.'
    );
  }

  const members: string[] = [];
  for (const entry of entries) {
    const raw = entry.name;
    const type = entry.type;
    if (type !== '-' && type !== 'd') {
      throw new RecoveryError('The archive contains links or special files; refusing to extract.');
    }
    if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) {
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
      'Could not open the archive. Check the archive passphrase and try again, or download the archive again if it is damaged.'
    );
  }
}

export type InstanceManifest = {
  format: string;
  createdAt?: string;
  schemaVersion?: number;
};

export async function readInstanceManifest(extractDir: string): Promise<InstanceManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(extractDir, 'manifest.json'), 'utf8'));
  } catch {
    throw new RecoveryError(
      'This is not a LazyBackup instance backup (no readable manifest.json). Choose a lazybackup-instance-*.tar.gz or .tar.gz.age file.'
    );
  }
  const manifest = parsed as Partial<InstanceManifest>;
  if (
    manifest &&
    typeof manifest.format === 'string' &&
    manifest.format.startsWith('lazybackup-instance-') &&
    manifest.format !== INSTANCE_FORMAT
  ) {
    throw new RecoveryError(
      `This archive was made by a newer LazyBackup version (format ${manifest.format}; this version reads ${INSTANCE_FORMAT}). Update LazyBackup, then try again.`
    );
  }
  if (!manifest || manifest.format !== INSTANCE_FORMAT) {
    throw new RecoveryError('This archive is not a LazyBackup instance backup.');
  }
  if (
    manifest.schemaVersion !== undefined &&
    manifest.schemaVersion !== null &&
    (typeof manifest.schemaVersion !== 'number' ||
      !Number.isInteger(manifest.schemaVersion) ||
      manifest.schemaVersion > INSTANCE_ARCHIVE_SCHEMA_VERSION)
  ) {
    const found =
      typeof manifest.schemaVersion === 'number'
        ? String(manifest.schemaVersion)
        : 'unknown';
    throw new RecoveryError(
      `This archive was made by a newer LazyBackup version (schema ${found}; this version supports up to ${INSTANCE_ARCHIVE_SCHEMA_VERSION}). Update LazyBackup, then try again.`
    );
  }
  return {
    format: manifest.format,
    createdAt: manifest.createdAt,
    schemaVersion:
      typeof manifest.schemaVersion === 'number' ? manifest.schemaVersion : undefined,
  };
}

export async function assertSqliteFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r');
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead !== SQLITE_HEADER.length || !head.equals(SQLITE_HEADER)) {
      throw new RecoveryError(
        'The archive does not contain a valid LazyBackup database. Download it again or choose another archive.'
      );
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
    throw new RecoveryError(
      'The archive is damaged and could not be extracted. Download it again or choose another file.'
    );
  });
}

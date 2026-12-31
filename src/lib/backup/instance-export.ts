import { createClient, type Client } from '@libsql/client';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { encryptFileWithPassphrase } from '@/lib/crypto/age';
import { normalizePassphrase } from '@/lib/crypto/passphrase';
import { exportVaultSecrets } from '@/lib/crypto/keys';
import {
  BunRuntimeUnavailableError,
  buildSqliteVacuumIntoStatement,
  snapshotSqliteLocal,
} from '@/lib/database';
import { db } from '@/lib/db';
import { SQLITE_BUSY_TIMEOUT_MS } from '@/lib/db/pragmas';
import { resolveSqliteFilePath } from '@/lib/db/sqlite-path';
import { INSTANCE_SNAPSHOT_KEY } from '@/lib/recovery/pause';
import { INSTANCE_ARCHIVE_SCHEMA_VERSION } from '@/lib/recovery/archive';
import type { ArchiveSelfTestResult } from '@/lib/backup/verify-artifact';
import {
  createArtifactInspector,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { streamCommandOutputToFile } from '@/lib/ssh/stream-command';

export { resolveSqliteFilePath } from '@/lib/db/sqlite-path';

export type InstanceSnapshotFallback = 'app-client' | null;

export type InstanceExportResult = {
  localPath: string;
  archiveName: string;
  tmpDir: string;
  passphraseWrapped: boolean;
  snapshotFallback: InstanceSnapshotFallback;
  /** Result of the gzip/tar self-test run on the plaintext tarball. */
  selfTest: ArchiveSelfTestResult | null;
  /** Hash + self-test computed on the streamed tar bytes (single pass). */
  inspection: ArtifactInspection;
  /** SHA-256 of the returned `localPath` file (ciphertext when passphrase-wrapped). */
  artifactSha256: string;
};

function sqliteFileUrl(filePath: string): string {
  return `file:${path.resolve(filePath).split('/').map(encodeURIComponent).join('/')}`;
}

/** The snapshot is the disaster-recovery copy: prove it opens before packing it. */
async function assertSnapshotIntact(client: Client): Promise<void> {
  const check = await client.execute('PRAGMA integrity_check');
  const result = String(check.rows[0]?.integrity_check ?? 'no result');
  if (result !== 'ok') {
    throw new Error(`The instance database snapshot is not consistent: ${result}`);
  }
}

/**
 * Snapshot without Bun: VACUUM INTO on the SQLite client the app already uses.
 * Copying data.db and its -wal is not an option: a checkpoint between the two
 * copies leaves files that do not belong together.
 */
async function snapshotWithAppClient(dbPath: string, targetPath: string): Promise<void> {
  const source = createClient({ url: sqliteFileUrl(dbPath), timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    await source.execute(buildSqliteVacuumIntoStatement(targetPath));
  } finally {
    source.close();
  }
  const snapshot = createClient({ url: sqliteFileUrl(targetPath) });
  try {
    await assertSnapshotIntact(snapshot);
  } finally {
    snapshot.close();
  }
}

/**
 * Snapshot the live instance database into the bundle. Bun's VACUUM INTO runs
 * in a separate process; when the app runs on Node without a Bun binary, the
 * app's own client does the same (it blocks the event loop meanwhile).
 */
export async function snapshotInstanceDatabase(
  dbPath: string,
  targetPath: string
): Promise<InstanceSnapshotFallback> {
  try {
    await snapshotSqliteLocal(dbPath, targetPath);
    return null;
  } catch (error) {
    if (!(error instanceof BunRuntimeUnavailableError)) throw error;
    await snapshotWithAppClient(dbPath, targetPath);
    return 'app-client';
  }
}

/**
 * Pack LazyBackup instance data: SQLite DB, age vault secrets, SSH key rows, manifest.
 * Optional passphrase wraps the tarball with age (not the instance age key).
 */
export async function packLazybackupInstance(options?: {
  passphrase?: string | null;
  archiveBaseName?: string;
  /** Abort the pack (run cancelled). */
  signal?: AbortSignal;
}): Promise<InstanceExportResult> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-instance-'));
  try {
    const staging = path.join(tmpDir, 'bundle');
    await fs.mkdir(staging, { recursive: true });

    options?.signal?.throwIfAborted();
    const dbPath = resolveSqliteFilePath();
    await fs.access(dbPath);
    // A plain copyFile of a WAL-mode database misses every commit still in
    // the -wal file (and can catch a checkpoint mid-write). VACUUM INTO gives
    // a consistent snapshot with all committed data.
    const snapshotFallback = await snapshotInstanceDatabase(
      dbPath,
      path.join(staging, 'data.db')
    );
    await stampInstanceSnapshot(path.join(staging, 'data.db'));

    const vault = await exportVaultSecrets();
    await fs.writeFile(
      path.join(staging, 'age-vault.json'),
      JSON.stringify(vault, null, 2),
      'utf8'
    );

    const sshRows = await db.query.sshKeys.findMany();
    await fs.writeFile(
      path.join(staging, 'ssh-keys.json'),
      JSON.stringify(
        sshRows.map((k) => ({
          id: k.id,
          name: k.name,
          privateKeyPath: k.privateKeyPath,
          publicKeyPath: k.publicKeyPath,
          privateKeyContent: k.privateKeyContent,
        })),
        null,
        2
      ),
      'utf8'
    );

    const manifest = {
      format: 'lazybackup-instance-v1',
      schemaVersion: INSTANCE_ARCHIVE_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      includes: ['data.db', 'age-vault.json', 'ssh-keys.json'],
      note: 'Restore manually: stop LazyBackup, replace SQLite, import age keys, restart. Passphrase-wrapped archives use age -d.',
    };
    await fs.writeFile(
      path.join(staging, 'manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf8'
    );

    const baseName = options?.archiveBaseName || 'lazybackup-instance';
    const tarName = `${baseName}.tar.gz`;
    const tarPath = path.join(tmpDir, tarName);

    const inspector = createArtifactInspector(tarName);
    await streamCommandOutputToFile({
      argv: ['tar', '-czf', '-', '-C', staging, '.'],
      outputPath: tarPath,
      signal: options?.signal,
      outputTransform: inspector,
      label: 'Instance archive pack',
    });
    const inspection = await inspector.result();
    // Contains the SQLite DB, age identities, and SSH keys: never group/world-readable.
    await fs.chmod(tarPath, 0o600);
    const selfTest = inspection.selfTest;

    const passphrase = normalizePassphrase(options?.passphrase ?? '');
    if (passphrase) {
      const encName = `${tarName}.age`;
      const encPath = path.join(tmpDir, encName);
      // Streams the tar through age; a bloated instance DB makes it GBs.
      const encrypted = await encryptFileWithPassphrase(tarPath, encPath, passphrase);
      await fs.chmod(encPath, 0o600);
      await fs.unlink(tarPath).catch(() => undefined);
      return {
        localPath: encPath,
        archiveName: encName,
        tmpDir,
        passphraseWrapped: true,
        snapshotFallback,
        selfTest,
        inspection,
        artifactSha256: encrypted.sha256,
      };
    }

    return {
      localPath: tarPath,
      archiveName: tarName,
      tmpDir,
      passphraseWrapped: false,
      snapshotFallback,
      selfTest,
      inspection,
      artifactSha256: inspection.sha256,
    };
  } catch (error) {
    // Never leave a plaintext DB / age vault / SSH keys in /tmp on failure.
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Mark the copy inside the archive (never the live database), so whoever
 * restores it, by hand or not, starts paused. See `lib/recovery/pause.ts`.
 */
async function stampInstanceSnapshot(dbCopy: string): Promise<void> {
  const client = createClient({ url: `file:${dbCopy}` });
  try {
    // The archive holds one file: nothing may stay behind in a -wal.
    await client.execute('PRAGMA journal_mode=DELETE');
    const table = await client.execute(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'"
    );
    if (table.rows.length === 0) return;
    await client.execute({
      sql: 'INSERT OR REPLACE INTO settings (id, key, value) VALUES (?, ?, ?)',
      args: [INSTANCE_SNAPSHOT_KEY, INSTANCE_SNAPSHOT_KEY, new Date().toISOString()],
    });
  } finally {
    client.close();
  }
}

/** Validate instance export prerequisites. */
export async function assertInstanceExportReadable(): Promise<{ dbPath: string }> {
  const dbPath = resolveSqliteFilePath();
  await fs.access(dbPath);
  return { dbPath };
}

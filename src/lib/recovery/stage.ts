import fs from 'fs/promises';
import path from 'path';
import { RecoveryError } from './errors';
import {
  assertSafeInstanceArchive,
  assertSqliteFile,
  decryptInstanceArchive,
  extractInstanceArchive,
  readInstanceManifest,
} from './archive';
import { pendingRestorePaths, type PendingRestoreMarker } from './apply-pending';

const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

/**
 * Decrypt and validate an instance archive, then stage its database next to
 * the live one. Nothing goes live until the next start (applyPendingInstanceRestore).
 * The marker is written last so an interrupted stage is never applied.
 */
export async function stageInstanceRestoreFromArchive(options: {
  encryptedArchivePath: string;
  passphrase: string;
  dbPath: string;
  /** Scratch directory; a fresh subdirectory is created inside it and removed afterwards. */
  workDir: string;
  fromPeerId: string;
  objectKey: string;
  now?: Date;
}): Promise<PendingRestoreMarker> {
  await fs.mkdir(options.workDir, { recursive: true, mode: 0o700 });
  const work = await fs.mkdtemp(path.join(options.workDir, 'stage-'));
  try {
    const tarPath = path.join(work, 'archive.tar.gz');
    await decryptInstanceArchive(options.encryptedArchivePath, tarPath, options.passphrase);
    await assertSafeInstanceArchive(tarPath);

    const extractDir = path.join(work, 'extract');
    await extractInstanceArchive(tarPath, extractDir);
    await fs.rm(tarPath, { force: true });

    await readInstanceManifest(extractDir);
    const dataDb = path.join(extractDir, 'data.db');
    await fs.access(dataDb).catch(() => {
      throw new RecoveryError('The archive does not contain a database.');
    });
    await assertSqliteFile(dataDb);

    const { marker: markerPath, pending } = pendingRestorePaths(options.dbPath);

    // Remove any earlier stage first: a stale sidecar would be applied to the new database.
    await fs.rm(markerPath, { force: true });
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      await fs.rm(`${pending}${suffix}`, { force: true });
    }

    await fs.copyFile(dataDb, pending);
    await fs.chmod(pending, 0o600);
    for (const suffix of SIDECAR_SUFFIXES) {
      const sidecar = path.join(extractDir, `data.db${suffix}`);
      if (await fs.access(sidecar).then(() => true, () => false)) {
        await fs.copyFile(sidecar, `${pending}${suffix}`);
        await fs.chmod(`${pending}${suffix}`, 0o600);
      }
    }

    const stagedAt = (options.now ?? new Date()).toISOString();
    const marker: PendingRestoreMarker = {
      stagedAt,
      fromPeerId: options.fromPeerId,
      objectKey: options.objectKey,
    };
    const tmpMarker = `${markerPath}.tmp`;
    await fs.writeFile(tmpMarker, JSON.stringify(marker, null, 2), { mode: 0o600 });
    await fs.rename(tmpMarker, markerPath);
    return marker;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}


import fs from 'fs/promises';
import path from 'path';
import { diskSpaceInfo, type DiskStatfsFn } from '@/lib/maintenance/disk-space';
import { RecoveryError } from './errors';
import {
  assertSqliteFile,
  assertSqliteIntegrity,
  decryptInstanceArchive,
  extractInstanceArchive,
  inspectInstanceArchive,
  readInstanceManifest,
} from './archive';
import {
  pendingRestorePaths,
  syncDirectory,
  writeFileDurably,
  type PendingRestoreMarker,
  type RecoveryArchiveSource,
} from './apply-pending';

const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;
/** Room for recovery-tmp scratch while the archive is extracted and staged. */
const STAGE_SPACE_HEADROOM_BYTES = 1024 * 1024;

/** Owner-only copy, on disk before the marker that commits the stage. */
async function copyDurably(from: string, to: string): Promise<void> {
  await fs.copyFile(from, to);
  await fs.chmod(to, 0o600);
  const handle = await fs.open(to, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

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
  source?: RecoveryArchiveSource;
  /** Defaults to the `.age` suffix of the archive path. */
  encrypted?: boolean;
  now?: Date;
  /** Test seam for the free-space check before extraction. */
  statfn?: DiskStatfsFn;
}): Promise<PendingRestoreMarker> {
  await fs.mkdir(options.workDir, { recursive: true, mode: 0o700 });
  const work = await fs.mkdtemp(path.join(options.workDir, 'stage-'));
  try {
    const encrypted =
      options.encrypted ?? options.encryptedArchivePath.toLowerCase().endsWith('.age');
    let tarPath: string;
    if (encrypted) {
      tarPath = path.join(work, 'archive.tar.gz');
      await decryptInstanceArchive(options.encryptedArchivePath, tarPath, options.passphrase);
    } else {
      tarPath = options.encryptedArchivePath;
    }
    const space = await diskSpaceInfo(work, options.statfn);
    const maxTotalBytes = space
      ? Math.max(0, Math.floor((space.freeBytes - STAGE_SPACE_HEADROOM_BYTES) / 2))
      : undefined;
    await inspectInstanceArchive(tarPath, { maxTotalBytes });

    const extractDir = path.join(work, 'extract');
    await extractInstanceArchive(tarPath, extractDir);
    if (encrypted) {
      await fs.rm(tarPath, { force: true });
    }

    await readInstanceManifest(extractDir);
    const dataDb = path.join(extractDir, 'data.db');
    await fs.access(dataDb).catch(() => {
      throw new RecoveryError(
        'The archive does not contain a database. Download it again or choose another archive.'
      );
    });
    await assertSqliteFile(dataDb);
    await fs.chmod(dataDb, 0o600).catch(() => undefined);
    for (const suffix of SIDECAR_SUFFIXES) {
      await fs.chmod(path.join(extractDir, `data.db${suffix}`), 0o600).catch(() => undefined);
    }
    await assertSqliteIntegrity(dataDb);

    const { marker: markerPath, pending } = pendingRestorePaths(options.dbPath);

    // Remove any earlier stage first: a stale sidecar would be applied to the new database.
    await fs.rm(markerPath, { force: true });
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
      await fs.rm(`${pending}${suffix}`, { force: true });
    }

    await copyDurably(dataDb, pending);
    for (const suffix of SIDECAR_SUFFIXES) {
      const sidecar = path.join(extractDir, `data.db${suffix}`);
      if (await fs.access(sidecar).then(() => true, () => false)) {
        await copyDurably(sidecar, `${pending}${suffix}`);
      }
    }

    const stagedAt = (options.now ?? new Date()).toISOString();
    const marker: PendingRestoreMarker = {
      stagedAt,
      fromPeerId: options.fromPeerId,
      objectKey: options.objectKey,
      ...(options.source ? { source: options.source } : {}),
    };
    await syncDirectory(path.dirname(options.dbPath));
    await writeFileDurably(markerPath, JSON.stringify(marker, null, 2));
    return marker;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}


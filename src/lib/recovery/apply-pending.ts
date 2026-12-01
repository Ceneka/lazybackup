import fs from 'fs/promises';

/**
 * Swap a staged instance database into place. Pure filesystem code: it must
 * not import '@/lib/db' (the db client opens the file at module load), so the
 * startup hook calls this before anything touches the database.
 *
 * Staged files sit next to the live database:
 *   <db>.restore-pending           restored data.db
 *   <db>.restore-pending-wal|-shm  optional sidecars from a WAL-copy snapshot
 *   <db>.restore-pending.json      marker, written last; its presence commits the stage
 */

export const RESTORE_PENDING_SUFFIX = '.restore-pending';
export const RESTORE_MARKER_SUFFIX = '.restore-pending.json';
const SIDECARS = ['', '-wal', '-shm'] as const;

export type PendingRestoreMarker = {
  stagedAt: string;
  fromPeerId: string;
  objectKey: string;
};

export function pendingRestorePaths(dbPath: string): { marker: string; pending: string } {
  return {
    marker: `${dbPath}${RESTORE_MARKER_SUFFIX}`,
    pending: `${dbPath}${RESTORE_PENDING_SUFFIX}`,
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export type AppliedInstanceRestore =
  | {
      applied: true;
      marker: PendingRestoreMarker;
      /** Suffix used for the pre-restore copies, e.g. `data.db.pre-restore-<stamp>`. */
      preRestoreBase: string;
    }
  | { applied: false; reason?: string };

/**
 * Apply a staged restore if one is committed. Current database files are kept
 * as `<db>.pre-restore-<stamp>[-wal|-shm]`, never deleted. Idempotent: a crash
 * mid-swap is finished on the next start.
 */
export async function applyPendingInstanceRestore(
  dbPath: string,
  now: Date = new Date()
): Promise<AppliedInstanceRestore> {
  const { marker, pending } = pendingRestorePaths(dbPath);
  if (!(await exists(marker))) {
    return { applied: false };
  }

  let parsed: PendingRestoreMarker | null = null;
  try {
    const raw = JSON.parse(await fs.readFile(marker, 'utf8')) as Partial<PendingRestoreMarker>;
    if (typeof raw.stagedAt === 'string' && typeof raw.fromPeerId === 'string') {
      parsed = {
        stagedAt: raw.stagedAt,
        fromPeerId: raw.fromPeerId,
        objectKey: typeof raw.objectKey === 'string' ? raw.objectKey : '',
      };
    }
  } catch {
    parsed = null;
  }

  if (!parsed || !(await exists(pending))) {
    // Marker without a usable pending database: nothing to apply. Drop it so
    // the next start does not keep retrying.
    await fs.unlink(marker).catch(() => undefined);
    return { applied: false, reason: parsed ? 'pending database missing' : 'invalid marker' };
  }

  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const preRestoreBase = `${dbPath}.pre-restore-${stamp}`;

  for (const suffix of SIDECARS) {
    const live = `${dbPath}${suffix}`;
    if (await exists(live)) {
      await fs.rename(live, `${preRestoreBase}${suffix}`);
    }
  }
  for (const suffix of SIDECARS) {
    const staged = `${pending}${suffix}`;
    if (await exists(staged)) {
      await fs.rename(staged, `${dbPath}${suffix}`);
    }
  }
  await fs.unlink(marker).catch(() => undefined);

  return { applied: true, marker: parsed, preRestoreBase };
}

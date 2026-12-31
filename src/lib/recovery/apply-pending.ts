import fs from 'fs/promises';
import path from 'path';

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
/** Next to the database: the next start treats it as a recovered instance. */
export const RECOVERED_SUFFIX = '.recovered';

/** Main file last: until it is in place the set does not look like a database. */
const SUFFIXES = ['-wal', '-shm', ''] as const;

export type RecoveryArchiveSource = 'peer' | 'upload' | 's3' | 'ssh';

export type PendingRestoreMarker = {
  stagedAt: string;
  fromPeerId: string;
  objectKey: string;
  /** Where the archive came from; older markers have no field and are `peer`. */
  source?: RecoveryArchiveSource;
};

/** Written into the marker before the first rename, so a crash can be resumed. */
type SwapProgress = {
  /** `aside`: moving the current files away; `install`: moving the staged ones in. */
  phase: 'aside' | 'install';
  preRestoreBase: string;
};

type StoredMarker = PendingRestoreMarker & { swap?: SwapProgress };

/** The swap stopped half-way: nothing may open the database until it is finished. */
export class UnfinishedRestoreSwapError extends Error {
  constructor(dbPath: string, cause: unknown) {
    super(
      `Swapping the recovered database into ${dbPath} stopped half-way (${
        cause instanceof Error ? cause.message : String(cause)
      }). No file was deleted. Fix the cause and restart: the next start continues.`,
      { cause }
    );
    this.name = 'UnfinishedRestoreSwapError';
  }
}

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

/** Make renames and new files in a folder survive a power cut. Best-effort. */
export async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, 'r').catch(() => null);
  if (!handle) return;
  await handle.sync().catch(() => undefined);
  await handle.close().catch(() => undefined);
}

/** Write a small file so that it is either the old or the complete new content. */
export async function writeFileDurably(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.tmp`;
  const handle = await fs.open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, filePath);
  await syncDirectory(path.dirname(filePath));
}

async function readMarker(markerPath: string): Promise<StoredMarker | null> {
  try {
    const raw = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Partial<StoredMarker>;
    if (typeof raw.stagedAt !== 'string' || typeof raw.fromPeerId !== 'string') return null;
    const swap =
      raw.swap &&
      (raw.swap.phase === 'aside' || raw.swap.phase === 'install') &&
      typeof raw.swap.preRestoreBase === 'string'
        ? raw.swap
        : undefined;
    return {
      stagedAt: raw.stagedAt,
      fromPeerId: raw.fromPeerId,
      objectKey: typeof raw.objectKey === 'string' ? raw.objectKey : '',
      ...(raw.source === 'peer' ||
      raw.source === 'upload' ||
      raw.source === 's3' ||
      raw.source === 'ssh'
        ? { source: raw.source }
        : {}),
      ...(swap ? { swap } : {}),
    };
  } catch {
    return null;
  }
}

/** Rename without ever replacing a file: a taken name gets `-2`, `-3`, … */
async function moveAside(from: string, base: string, suffix: string): Promise<void> {
  let target = `${base}${suffix}`;
  for (let index = 2; await exists(target); index += 1) {
    target = `${base}-${index}${suffix}`;
  }
  await fs.rename(from, target);
}

/**
 * Where the current files go. Versions without a recorded swap could die after
 * moving only the main file away: keep its sidecars under the same name.
 */
async function choosePreRestoreBase(dbPath: string, now: Date): Promise<string> {
  if (!(await exists(dbPath)) && (await exists(`${dbPath}-wal`))) {
    const prefix = `${path.basename(dbPath)}.pre-restore-`;
    const names = (await fs.readdir(path.dirname(dbPath)))
      .filter((name) => name.startsWith(prefix) && !/-(?:wal|shm)$/.test(name))
      .sort();
    const newest = names.at(-1);
    if (newest) {
      const base = path.join(path.dirname(dbPath), newest);
      if (!(await exists(`${base}-wal`))) return base;
    }
  }
  return `${dbPath}.pre-restore-${now.toISOString().replace(/[:.]/g, '-')}`;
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
 * as `<db>.pre-restore-<stamp>[-wal|-shm]`, never deleted. Progress is stored
 * in the marker, so a crash at any step is finished on the next start.
 */
export async function applyPendingInstanceRestore(
  dbPath: string,
  now: Date = new Date()
): Promise<AppliedInstanceRestore> {
  const { marker: markerPath, pending } = pendingRestorePaths(dbPath);
  if (!(await exists(markerPath))) {
    return { applied: false };
  }

  const marker = await readMarker(markerPath);
  const save = (swap: SwapProgress) =>
    writeFileDurably(markerPath, JSON.stringify({ ...marker, swap }, null, 2));

  let swap = marker?.swap;
  if (marker && !swap) {
    if (await exists(pending)) {
      swap = { phase: 'aside', preRestoreBase: await choosePreRestoreBase(dbPath, now) };
    } else if (
      (await exists(dbPath)) &&
      (await exists(`${pending}-wal`)) &&
      !(await exists(`${dbPath}-wal`))
    ) {
      // An older version died after installing the main file: finish with the
      // WAL, which holds committed data. The marker proves nothing opened it.
      swap = { phase: 'install', preRestoreBase: await choosePreRestoreBase(dbPath, now) };
    }
    if (swap) await save(swap);
  }
  if (!marker || !swap) {
    // Marker without a usable pending database: nothing to apply. Drop it so
    // the next start does not keep retrying.
    await fs.unlink(markerPath).catch(() => undefined);
    return { applied: false, reason: marker ? 'pending database missing' : 'invalid marker' };
  }

  try {
    if (swap.phase === 'aside') {
      for (const suffix of SUFFIXES) {
        if (await exists(`${dbPath}${suffix}`)) {
          await moveAside(`${dbPath}${suffix}`, swap.preRestoreBase, suffix);
        }
      }
      await syncDirectory(path.dirname(dbPath));
      swap = { ...swap, phase: 'install' };
      await save(swap);
    }
    for (const suffix of SUFFIXES) {
      if (await exists(`${pending}${suffix}`)) {
        if (await exists(`${dbPath}${suffix}`)) {
          await moveAside(`${dbPath}${suffix}`, swap.preRestoreBase, suffix);
        }
        await fs.rename(`${pending}${suffix}`, `${dbPath}${suffix}`);
      }
    }
    await syncDirectory(path.dirname(dbPath));
    // Before the marker goes: the recovered database must start paused.
    await writeFileDurably(
      `${dbPath}${RECOVERED_SUFFIX}`,
      JSON.stringify({ source: 'bro', stagedAt: marker.stagedAt })
    );
    await fs.unlink(markerPath);
    await syncDirectory(path.dirname(dbPath));
  } catch (error) {
    throw new UnfinishedRestoreSwapError(dbPath, error);
  }

  const { stagedAt, fromPeerId, objectKey } = marker;
  return {
    applied: true,
    marker: { stagedAt, fromPeerId, objectKey },
    preRestoreBase: swap.preRestoreBase,
  };
}

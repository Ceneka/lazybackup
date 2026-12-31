import fs from 'fs/promises';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import { PEER_ONLINE_WINDOW_MS } from '@/lib/bro/peer-status';
import { getRecall } from '@/lib/peer/recall';
import { RecoveryError } from './errors';
import { pendingRestorePaths, type PendingRestoreMarker } from './apply-pending';
import { stageInstanceRestoreFromArchive } from './stage';
import { getRecoveryFetchJob, type RecoveryFetchJob } from './fetch';
import { canRecoverFromCounts, isFreshFromCounts, readInstanceCounts } from './fresh';
import { loadRecoveryInventory, type RecoveryCandidate, type RecoveryInventorySummary } from './candidates';
import { instanceDbPath, recoveryWorkDir } from './paths';

/**
 * The single recovery peer: exactly one friend row and no backup configs.
 * Anything else means this is not a rebuild in progress.
 */
export async function requireRecoveryPeer(): Promise<{ id: string; name: string }> {
  const counts = await readInstanceCounts();
  if (counts.backupConfigs > 0) {
    throw new RecoveryError('This instance already has backups. Recovery only runs on a fresh install.', 409);
  }
  const rows = await db.select({ id: peers.id, name: peers.name }).from(peers);
  if (rows.length !== 1) {
    throw new RecoveryError('Import a recovery kit first.', 409);
  }
  return rows[0]!;
}

export async function readStagedRestore(dbPath: string = instanceDbPath()): Promise<PendingRestoreMarker | null> {
  const { marker } = pendingRestorePaths(dbPath);
  try {
    const parsed = JSON.parse(await fs.readFile(marker, 'utf8')) as PendingRestoreMarker;
    return parsed;
  } catch {
    return null;
  }
}

/** Upload/S3/SSH archives may be staged on a fresh install (one friend at most, no backups). */
export async function requireRecoveryFreshForArchive(): Promise<void> {
  const counts = await readInstanceCounts();
  if (!canRecoverFromCounts(counts)) {
    throw new RecoveryError(
      'This instance already has backups. Recovery only runs on a fresh install.',
      409
    );
  }
}

/**
 * Decrypt the ready archive with the passphrase and stage it. The live
 * database is untouched until the app restarts.
 */
export async function stageInstanceRestore(passphrase?: string): Promise<PendingRestoreMarker> {
  const dbPath = instanceDbPath();
  const job = getRecoveryFetchJob();
  if (!job || job.status !== 'ready' || !job.localPath) {
    throw new RecoveryError(
      job?.status === 'failed' && job.error
        ? job.error
        : 'Choose or download an archive first.',
      409
    );
  }
  if (job.source === 'friend') {
    await requireRecoveryPeer();
  } else {
    await requireRecoveryFreshForArchive();
  }
  if (job.encrypted && !passphrase?.trim()) {
    throw new RecoveryError('Enter the archive passphrase to open this archive.', 400);
  }
  return stageInstanceRestoreFromArchive({
    encryptedArchivePath: job.localPath,
    passphrase: passphrase ?? '',
    dbPath,
    workDir: recoveryWorkDir(dbPath),
    source: job.source === 'friend' ? 'peer' : job.source,
    fromPeerId: job.peerId ?? '',
    objectKey: job.objectKey,
    encrypted: job.encrypted,
  });
}

export type RecoveryFetchView = RecoveryFetchJob & {
  /** Friend-side progress: pending, uploading, ready, … (from the recall row). */
  friendStatus: string | null;
};

export type RecoveryState = {
  fresh: boolean;
  hasBackupConfigs: boolean;
  peer: { id: string; name: string; online: boolean; lastSeenAt: string | null } | null;
  inventory: RecoveryInventorySummary | null;
  candidates: RecoveryCandidate[];
  fetchJob: RecoveryFetchView | null;
  staged: PendingRestoreMarker | null;
};

export async function buildRecoveryState(now: number = Date.now()): Promise<RecoveryState> {
  const counts = await readInstanceCounts();
  const peerRows = await db.select().from(peers);
  const row = peerRows.length === 1 ? peerRows[0]! : null;

  let inventory: RecoveryInventorySummary | null = null;
  let candidates: RecoveryCandidate[] = [];
  if (row) {
    const loaded = await loadRecoveryInventory(row.id);
    inventory = loaded.inventory;
    candidates = loaded.candidates;
  }

  let fetchJob: RecoveryFetchView | null = null;
  const job = getRecoveryFetchJob();
  if (job) {
    const recall = job.recallId ? await getRecall(job.recallId) : null;
    fetchJob = { ...job, friendStatus: recall?.status ?? null };
  }

  const lastSeenAt = row?.lastSeenAt ? new Date(row.lastSeenAt) : null;
  return {
    fresh: isFreshFromCounts(counts),
    hasBackupConfigs: counts.backupConfigs > 0,
    peer: row
      ? {
          id: row.id,
          name: row.name,
          online: lastSeenAt !== null && now - lastSeenAt.getTime() <= PEER_ONLINE_WINDOW_MS,
          lastSeenAt: lastSeenAt?.toISOString() ?? null,
        }
      : null,
    inventory,
    candidates,
    fetchJob,
    staged: await readStagedRestore(),
  };
}

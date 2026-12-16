import { and, eq } from 'drizzle-orm';
import type { db as appDb } from '@/lib/db';
import { backupHistory, peerRunObjects } from '@/lib/db/schema';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { stagedObjectExists } from '@/lib/peer/staging';

/**
 * Mailbox delivery reconciliation (C4 + success-ping timing).
 *
 * A peer backup is written as `success` while the artifact is only staged for
 * the friend. Delivery is confirmed when the ACK clears `mailboxPending`.
 * Deduplicated runs stage many objects tracked in `peer_run_objects`: they
 * count as delivered only once every tracked object is ACKed (and their rows
 * are then dropped). These helpers own the race-sensitive spots:
 * - ACK after the success row exists -> clear by artifact path / run, ping once.
 * - ACK before the success row exists -> tracking rows are all acked, so the
 *   success write reconciles immediately, ping once.
 *
 * Executor + notifier are injected so the race is unit-testable without
 * mocking the global database module.
 */

export type HistoryWriter = Pick<typeof appDb, 'update' | 'select' | 'delete'>;
export type DeliveredNotifier = (
  historyId: string,
  configId?: string | null
) => void;

type Row = { id: string; configId: string | null };

async function clearById(
  executor: HistoryWriter,
  historyId: string,
  notifyDelivered: DeliveredNotifier
): Promise<Row[]> {
  const cleared = await executor
    .update(backupHistory)
    .set({ mailboxPending: false })
    .where(and(eq(backupHistory.id, historyId), eq(backupHistory.mailboxPending, true)))
    .returning({ id: backupHistory.id, configId: backupHistory.configId });
  for (const row of cleared) notifyDelivered(row.id, row.configId);
  return cleared;
}

async function trackingStats(
  executor: HistoryWriter,
  historyId: string
): Promise<{ total: number; unacked: number }> {
  const rows = await executor
    .select({ acked: peerRunObjects.acked })
    .from(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
  const unacked = rows.filter((row) => !row.acked).length;
  return { total: rows.length, unacked };
}

async function deleteTrackingRows(
  executor: HistoryWriter,
  historyId: string
): Promise<void> {
  await executor
    .delete(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
}

/**
 * Decide whether a just-written success row is still waiting for the friend.
 * Returns the effective `mailboxPending` value.
 */
export async function reconcileDeliveryAfterSuccess(options: {
  executor: HistoryWriter;
  historyId: string;
  configId?: string | null;
  artifactPath?: string | null;
  mailboxPending?: boolean;
  notifyDelivered: DeliveredNotifier;
  stagedExists?: (peerId: string, objectKey: string) => Promise<boolean>;
}): Promise<boolean> {
  const {
    executor,
    historyId,
    configId,
    artifactPath,
    mailboxPending,
    notifyDelivered,
  } = options;

  // Deduplicated Bro Space runs: tracking rows exist from staging/upload time.
  // Delivered only when the run is success (we just wrote it) and no row is
  // still unacked.
  if (artifactPath && parsePeerArtifactPath(artifactPath)) {
    const stats = await trackingStats(executor, historyId);
    if (stats.total > 0) {
      if (stats.unacked > 0) {
        if (!mailboxPending) {
          await executor
            .update(backupHistory)
            .set({ mailboxPending: true })
            .where(
              and(
                eq(backupHistory.id, historyId),
                eq(backupHistory.mailboxPending, false)
              )
            );
        }
        return true;
      }
      if (!mailboxPending) {
        notifyDelivered(historyId, configId);
        await deleteTrackingRows(executor, historyId);
        return false;
      }
      const cleared = await executor
        .update(backupHistory)
        .set({ mailboxPending: false, deliveryError: null })
        .where(
          and(
            eq(backupHistory.id, historyId),
            eq(backupHistory.mailboxPending, true)
          )
        )
        .returning({ id: backupHistory.id, configId: backupHistory.configId });
      for (const row of cleared) notifyDelivered(row.id, row.configId);
      await deleteTrackingRows(executor, historyId);
      return false;
    }
  }

  if (!mailboxPending) {
    notifyDelivered(historyId, configId);
    return false;
  }

  const ref = parsePeerArtifactPath(artifactPath);
  if (!ref) return true; // Cannot check; leave the pending flag alone.

  const checkStaged = options.stagedExists ?? stagedObjectExists;
  const stillStaged = await checkStaged(ref.peerId, ref.objectKey).catch(() => true);
  if (stillStaged) return true;

  // ACK won the race: the staged file is gone and (probably) a verified ACK
  // already fired before this row existed. Clear + ping from here, once.
  await clearById(executor, historyId, notifyDelivered);
  return false;
}

/**
 * ACK path: clear every pending row for this artifact and ping only rows the
 * conditional update actually flipped (so a concurrent reconciliation cannot
 * double-ping). Deduplicated runs are skipped while any tracked object is
 * still unacked; once fully acked their rows are removed.
 */
export async function clearPendingForArtifact(options: {
  executor: HistoryWriter;
  artifactPath: string;
  notifyDelivered: DeliveredNotifier;
}): Promise<number> {
  const candidates = await options.executor
    .select({
      id: backupHistory.id,
      configId: backupHistory.configId,
      status: backupHistory.status,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.artifactPath, options.artifactPath),
        eq(backupHistory.mailboxPending, true)
      )
    );

  let clearedCount = 0;
  for (const candidate of candidates) {
    const stats = await trackingStats(options.executor, candidate.id);
    if (stats.total > 0) {
      if (stats.unacked > 0) continue;
      // Dedup delivery requires the success row (it is written before ACK
      // normally; an ACK during a running row must wait for reconciliation).
      if (candidate.status !== 'success') continue;
    }
    const cleared = await options.executor
      .update(backupHistory)
      .set({ mailboxPending: false })
      .where(
        and(
          eq(backupHistory.id, candidate.id),
          eq(backupHistory.mailboxPending, true)
        )
      )
      .returning({ id: backupHistory.id, configId: backupHistory.configId });
    for (const row of cleared) {
      options.notifyDelivered(row.id, row.configId);
      clearedCount += 1;
    }
    if (stats.total > 0) {
      await deleteTrackingRows(options.executor, candidate.id);
    }
  }
  return clearedCount;
}

/**
 * Mark a fully-acked successful dedup run delivered: clear pending (pinging
 * only if it actually flipped) and drop its tracking rows.
 */
export async function completeDeliveredDedupRun(options: {
  executor: HistoryWriter;
  historyId: string;
  notifyDelivered: DeliveredNotifier;
}): Promise<boolean> {
  const cleared = await options.executor
    .update(backupHistory)
    .set({ mailboxPending: false, deliveryError: null })
    .where(
      and(
        eq(backupHistory.id, options.historyId),
        eq(backupHistory.mailboxPending, true)
      )
    )
    .returning({ id: backupHistory.id, configId: backupHistory.configId });
  for (const row of cleared) options.notifyDelivered(row.id, row.configId);
  await deleteTrackingRows(options.executor, options.historyId);
  return cleared.length > 0;
}

import { db } from '@/lib/db';
import { backupConfigs, backupHistory, s3Profiles } from '@/lib/db/schema';
import { emitBackupEvent } from '@/lib/events/backup-events';
import { beginLiveRun, finishLiveRun } from '@/lib/events/run-live-log';
import { markSupersededArtifacts } from '@/lib/backup/artifact-retention';
import {
  clearPendingForArtifact,
  completeDeliveredDedupRun,
  reconcileDeliveryAfterSuccess,
} from '@/lib/backup/mailbox-reconcile';
import { eq } from 'drizzle-orm';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import {
  getPeerRunObjectStats,
  markPeerRunObjectsAcked,
} from '@/lib/peer/run-objects';
import { isCancelledFailure } from '@/lib/scheduler/retry-policy';
import {
  buildRestoreSnapshot,
  parseRestoreSnapshot,
  type RestoreConfigSnapshot,
} from './restore-snapshot';
import { withEncryptionRecipientsFingerprint } from './encryption-snapshot';
import { capLogOutput } from './log-cap';
import { hasRunWarnings } from './run-warnings';
import { isFailureNotificationDeferred } from './failure-notify-defer';
import {
  exhaustOlderRetryFailures,
  recoverRetryFailuresForSuccess,
} from './retry-state';

// Re-exported for existing callers/tests (`./history` used to own the cap).
export { LOG_OUTPUT_MAX_CHARS, capLogOutput } from './log-cap';

async function backupNameForConfig(configId: string): Promise<string> {
  const row = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
    columns: { name: true },
  });
  return row?.name || 'Backup';
}

function emitStarted(options: { historyId: string; configId: string; backupName: string }) {
  emitBackupEvent({
    type: 'backup.started',
    historyId: options.historyId,
    configId: options.configId,
    backupName: options.backupName,
    status: 'running',
    at: new Date().toISOString(),
  });
}

function emitFinished(options: {
  historyId: string;
  configId: string;
  backupName: string;
  status: 'success' | 'failed';
  errorMessage?: string;
  mailboxPending?: boolean;
}) {
  emitBackupEvent({
    type: 'backup.finished',
    historyId: options.historyId,
    configId: options.configId,
    backupName: options.backupName,
    status: options.status,
    errorMessage: options.errorMessage,
    mailboxPending: options.mailboxPending,
    at: new Date().toISOString(),
  });
}

async function withDestinationS3Location(
  snapshot: RestoreConfigSnapshot
): Promise<RestoreConfigSnapshot> {
  if (snapshot.destinationKind !== 's3' || !snapshot.destinationS3ProfileId) return snapshot;
  const profile = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, snapshot.destinationS3ProfileId),
    columns: { endpoint: true, bucket: true },
  });
  if (!profile) return snapshot;
  return { ...snapshot, destinationS3Location: `${profile.endpoint}|${profile.bucket}` };
}

async function buildStoredConfigSnapshot(
  input: RestoreConfigSnapshot | string | undefined,
  config: Parameters<typeof buildRestoreSnapshot>[0]
): Promise<string> {
  if (typeof input === 'string') {
    const parsed = parseRestoreSnapshot(input);
    if (!parsed) return input;
    return JSON.stringify(
      await withEncryptionRecipientsFingerprint(await withDestinationS3Location(parsed))
    );
  }
  return JSON.stringify(
    await withEncryptionRecipientsFingerprint(
      await withDestinationS3Location(input ?? buildRestoreSnapshot(config))
    )
  );
}

/**
 * Create a new backup history entry for a started backup
 */
export async function createBackupHistoryEntry(
  configId: string,
  options?: {
    backupName?: string;
    configSnapshot?: RestoreConfigSnapshot | string;
    /** Runs started by the scheduler: 0 for the first attempt, 1+ for retries. */
    retryAttempt?: number;
  }
) {
  const id = crypto.randomUUID();
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
  });
  if (!config) {
    throw new Error(`Backup configuration with ID ${configId} not found`);
  }
  const backupName = options?.backupName ?? config.name ?? 'Backup';
  // Freeze the restore-relevant config now: later edits must not redirect
  // restores of this run. Legacy rows keep configSnapshot null (live config).
  // Linked copies pass their own merged snapshot (parent source + copy dest).
  const configSnapshot = await buildStoredConfigSnapshot(options?.configSnapshot, config);

  const newEntry = await db
    .insert(backupHistory)
    .values({
      id,
      configId,
      startTime: new Date(),
      status: 'running',
      configSnapshot,
      ...(options?.retryAttempt !== undefined
        ? { retryAttempt: options.retryAttempt }
        : {}),
    })
    .returning();

  beginLiveRun('backup', id, configId);
  emitStarted({ historyId: id, configId, backupName });

  return newEntry[0];
}

function fireSuccessPing(historyId: string, configId?: string | null) {
  void import('@/lib/notify/success-ping')
    .then(({ notifyBackupSuccess }) =>
      notifyBackupSuccess({
        historyId,
        configId: configId ?? undefined,
      })
    )
    .catch((notifyError) => {
      console.error('Success ping notify error:', notifyError);
    });
}

/**
 * Update a backup history entry with success status
 */
export async function updateBackupHistorySuccess(
  historyId: string,
  stats: {
    fileCount?: number;
    totalSize?: number;
    transferredSize?: number;
    logOutput?: string;
    artifactPath?: string;
    artifactSha256?: string | null;
    /** Bytes the landed artifact occupies at the destination (null for trees). */
    artifactSize?: number | null;
    mailboxPending?: boolean;
    sourceSha256?: string;
    uploadSkipped?: boolean;
    artifactUploadedAt?: Date;
    /** Server→server only (null for other directions). */
    transferMode?: 'direct' | 'relay' | null;
    transferModeReason?: string | null;
  }
) {
  const {
    fileCount,
    totalSize,
    transferredSize,
    logOutput,
    artifactPath,
    artifactSha256,
    artifactSize,
    mailboxPending,
    sourceSha256,
    uploadSkipped,
    artifactUploadedAt,
    transferMode,
    transferModeReason,
  } = stats;
  
  // Update the history entry with success status and stats
  const updatedEntry = await db.update(backupHistory)
    .set({
      endTime: new Date(),
      status: 'success',
      fileCount,
      totalSize,
      transferredSize,
      logOutput: capLogOutput(logOutput),
      // From the whole log: the stored one may be cut.
      hasWarnings: hasRunWarnings(logOutput),
      // A fresh success is not a delivery failure; drop any stale reason.
      deliveryError: null,
      ...(artifactPath !== undefined ? { artifactPath } : {}),
      ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
      ...(artifactSize !== undefined ? { artifactSize } : {}),
      ...(mailboxPending !== undefined ? { mailboxPending } : {}),
      ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
      ...(uploadSkipped !== undefined ? { uploadSkipped } : {}),
      ...(artifactUploadedAt !== undefined ? { artifactUploadedAt } : {}),
      ...(transferMode !== undefined ? { transferMode } : {}),
      ...(transferModeReason !== undefined ? { transferModeReason } : {}),
    })
    .where(eq(backupHistory.id, historyId))
    .returning();

  const updatedRow = updatedEntry[0];
  // A successful run resolves any earlier failed-scheduled attempts of this
  // config whose retries were still pending/scheduled: they were recovered by
  // this run (no separate alert needed).
  if (updatedRow?.configId) {
    try {
      await recoverRetryFailuresForSuccess({
        configId: updatedRow.configId,
        successHistoryId: historyId,
        successStartTime: new Date(updatedRow.startTime),
        database: db,
      });
    } catch (recoveryError) {
      console.warn('Failed to mark retried failures as recovered:', recoveryError);
    }
  }
  // Non-versioned destinations (database/volume/Git archives, path trees, S3
  // keys) reuse the same artifact path every run. Once this run's success row
  // exists, older rows of this config point at the new bytes: mark them gone
  // instead of letting a restore silently return the wrong data. An
  // unchanged-skip run reused the exact same object, so older rows stay valid.
  if (artifactPath && updatedRow?.configId && uploadSkipped !== true) {
    try {
      await markSupersededArtifacts({
        configId: updatedRow.configId,
        artifactPath,
        currentHistoryId: historyId,
      });
    } catch (supersedeError) {
      console.warn('Failed to mark superseded artifacts:', supersedeError);
    }
  }

  // Mailbox staging is not off-host yet — ping when the bro ACK verifies.
  // The helper also resolves the race where the ACK lands before this row.
  const effectivePending = await reconcileDeliveryAfterSuccess({
    executor: db,
    historyId,
    configId: updatedEntry[0]?.configId,
    artifactPath: updatedEntry[0]?.artifactPath,
    mailboxPending,
    notifyDelivered: fireSuccessPing,
  });

  const configId = updatedEntry[0]?.configId;
  finishLiveRun('backup', historyId);
  if (configId) {
    const backupName = await backupNameForConfig(configId);
    emitFinished({
      historyId,
      configId,
      backupName,
      status: 'success',
      mailboxPending: effectivePending,
    });
    // Fire-and-forget: if this backup has history rows marked as damaged, a
    // quick verification after the run clears them once the new run healed them.
    void import('./verify-runs')
      .then(({ triggerAfterRunVerify }) => triggerAfterRunVerify(configId))
      .catch((verifyError) => {
        console.warn(`After-run verification trigger failed for ${configId}:`, verifyError);
      });
  }

  return updatedEntry[0];
}

/**
 * Persist (or clear) the Bro delivery failure reason for a mailbox artifact.
 *
 * Every failure/success site writes through here so the history APIs can trust
 * the column and only fall back to the peer report for legacy rows. A non-peer
 * path cannot be delivered off-host, so it is a no-op.
 */
export async function setDeliveryErrorForArtifact(
  artifactPath: string,
  message: string | null,
  executor: Pick<typeof db, 'update'> = db
): Promise<number> {
  const ref = parsePeerArtifactPath(artifactPath);
  if (!ref) return 0;
  const updated = await executor
    .update(backupHistory)
    .set({ deliveryError: message })
    .where(eq(backupHistory.artifactPath, artifactPath))
    .returning({ id: backupHistory.id });
  return updated.length;
}

/** Bro verified it stored the staged object; clear pending flag and fire success ping. */
export async function clearMailboxPendingForArtifact(artifactPath: string) {
  // Atomic conditional update: an ACK that races the success-write race check
  // clears the row once and only the winner fires the ping.
  await clearPendingForArtifact({
    executor: db,
    artifactPath,
    notifyDelivered: fireSuccessPing,
  });
  // Verified delivery wins: a previous failure reason is stale now.
  await setDeliveryErrorForArtifact(artifactPath, null);
}

/**
 * A deduplicated Bro Space run is delivered once it is success and every
 * tracked object (packs, indexes, manifest) is acked. Clear pending, drop the
 * stale delivery error and fire the success ping exactly once; then remove the
 * tracking rows.
 */
export async function deliverFullyAckedDedupRun(historyId: string): Promise<boolean> {
  const row = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    columns: { id: true, status: true, mailboxPending: true },
  });
  if (!row || row.status !== 'success') return false;
  const stats = await getPeerRunObjectStats(historyId);
  if (stats.total === 0 || stats.unacked > 0) return false;
  await completeDeliveredDedupRun({
    executor: db,
    historyId,
    notifyDelivered: fireSuccessPing,
  });
  return true;
}

/**
 * ACK route helper: mark `(peer, objectKey)` acked, apply the existing
 * artifact-path delivery rules (guarded for dedup runs), and complete any
 * deduplicated run whose last object just arrived.
 */
export async function completePeerMailboxAck(
  peerId: string,
  objectKey: string
): Promise<void> {
  const affectedHistoryIds = await markPeerRunObjectsAcked(peerId, objectKey);
  await clearMailboxPendingForArtifact(`peer://${peerId}/${objectKey}`);
  for (const historyId of affectedHistoryIds) {
    await deliverFullyAckedDedupRun(historyId);
  }
}

/**
 * Reason for a `failed` Bro delivery. Prefers the persisted `delivery_error`;
 * legacy rows (and failures recorded only on the peer) fall back to the peer
 * report that names this object. Stored/waiting rows never carry an error.
 */
export function deliveryErrorForHistoryRow(
  row: {
    deliveryError?: string | null;
    artifactPath?: string | null;
    /** Tracked dedup objects (packs/indexes/manifest) for this run. */
    trackedObjectKeys?: string[] | null;
    backupConfig?: {
      destinationPeer?: { remoteLastError?: string | null } | null;
    } | null;
  },
  deliveryState: string | null
): string | null {
  if (deliveryState !== 'failed') return null;
  const persisted = row.deliveryError?.trim();
  if (persisted) return persisted;
  const remote = row.backupConfig?.destinationPeer?.remoteLastError?.trim();
  if (!remote) return null;
  const ref = parsePeerArtifactPath(row.artifactPath);
  // Only a report that names this object (or any tracked object of this
  // deduplicated run) is about this run (same rule `deliveryStateForHistoryRow`
  // uses to mark it failed).
  const tracked = row.trackedObjectKeys ?? [];
  const namesRun =
    (ref && remote.includes(ref.objectKey)) ||
    tracked.some((key) => key && remote.includes(key));
  return namesRun ? remote : null;
}

/**
 * Update a backup history entry with failed status
 */
export async function updateBackupHistoryFailure(
  historyId: string,
  error: Error | string,
  options?: {
    logOutput?: string;
    configId?: string;
    backupName?: string;
    transferMode?: 'direct' | 'relay' | null;
    transferModeReason?: string | null;
    /**
     * Fire the failure webhook (default true). An operator cancelling a run is
     * deliberate and must not page anyone; a time limit still notifies.
     */
    notify?: boolean;
  }
) {
  const errorMessage = error instanceof Error ? error.message : String(error);

  // Queued scheduled/catch-up/retry failures are deferred to the retry
  // controller: write `retry_state='pending'` and let it either schedule a
  // retry or fire the webhook when the chain stops. Operator cancels (and the
  // time-limit cancel message) keep their existing immediate behavior.
  const deferNotification =
    options?.notify !== false &&
    !isCancelledFailure(errorMessage) &&
    isFailureNotificationDeferred(historyId);

  // Update the history entry with failure status
  const updatedEntry = await db.update(backupHistory)
    .set({
      endTime: new Date(),
      status: 'failed',
      errorMessage,
      // A failed run is not waiting for an ACK anymore; a late ACK must not
      // fire a success ping for it.
      mailboxPending: false,
      ...(deferNotification
        ? { retryState: 'pending' as const, retryAt: null }
        : {}),
      ...(options?.logOutput
        ? { logOutput: capLogOutput(options.logOutput) }
        : {}),
      ...(options?.transferMode !== undefined
        ? { transferMode: options.transferMode }
        : {}),
      ...(options?.transferModeReason !== undefined
        ? { transferModeReason: options.transferModeReason }
        : {}),
    })
    .where(eq(backupHistory.id, historyId))
    .returning();

  const updatedRow = updatedEntry[0];
  const rowConfigId = options?.configId ?? updatedRow?.configId;

  if (!deferNotification && updatedRow?.configId) {
    // A non-deferred failure ends any earlier deferred chain of this config.
    // When the new failure notifies (manual/time-limit), older rows resolve
    // silently; when it does not (operator cancel), the newest older deferred
    // failure still alerts so no alert is lost.
    try {
      await exhaustOlderRetryFailures({
        configId: updatedRow.configId,
        beforeStartTime: new Date(updatedRow.startTime),
        notifyLatest: options?.notify === false,
        backupName: options?.backupName,
        database: db,
      });
    } catch (resolveError) {
      console.warn('Failed to resolve earlier retry failures:', resolveError);
    }
  }

  // Fire-and-forget: never block or fail the backup outcome on webhook errors
  if (options?.notify !== false && !deferNotification) {
    void import('@/lib/notify/failure-webhook')
      .then(({ notifyBackupFailure }) =>
        notifyBackupFailure({
          historyId,
          errorMessage,
          configId: rowConfigId,
          backupName: options?.backupName,
        })
      )
      .catch((notifyError) => {
        console.error('Failure webhook notify error:', notifyError);
      });
  }

  finishLiveRun('backup', historyId);
  if (rowConfigId) {
    const backupName = options?.backupName ?? (await backupNameForConfig(rowConfigId));
    emitFinished({
      historyId,
      configId: rowConfigId,
      backupName,
      status: 'failed',
      errorMessage,
    });
  }

  return updatedEntry[0];
}

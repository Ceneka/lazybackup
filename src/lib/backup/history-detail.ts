import { historyBackupConfigWith } from '@/lib/api/history-query';
import { redactHistoryEntry } from '@/lib/api/redact';
import { artifactDamageForRow } from '@/lib/backup/artifact-damage';
import { deliveryErrorForHistoryRow } from '@/lib/backup/history';
import {
  parseRestoreSnapshot,
  restoreDefaultsFromSnapshot,
} from '@/lib/backup/restore-snapshot';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { getLiveLogSnapshot } from '@/lib/events/run-live-log';
import { logWindow, type LogWindowOptions } from '@/lib/backup/log-window';
import { deliveryStateForHistoryRow, parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { getPeerRunObjectStats, listPeerRunObjectKeysByHistory } from '@/lib/peer/run-objects';
import { eq, inArray } from 'drizzle-orm';

export async function loadHistoryDetail(
  id: string,
  logOpts?: LogWindowOptions
): Promise<Record<string, unknown> | null> {
  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
    with: {
      backupConfig: historyBackupConfigWith,
    },
  });
  if (!historyEntry) return null;

  const snapshot = parseRestoreSnapshot(historyEntry.configSnapshot);
  const restoreDefaults = historyEntry.backupConfig
    ? restoreDefaultsFromSnapshot(snapshot, historyEntry.backupConfig)
    : null;
  // The restore dialog hints that an empty password uses the saved one, and a
  // copy run's saved password lives on the parent config.
  if (restoreDefaults?.databaseConnection) {
    const ids = [historyEntry.configId, snapshot?.copyOfConfigId].filter(
      (value): value is string => Boolean(value)
    );
    const rows = ids.length
      ? await db
          .select({ dbPassword: backupConfigs.dbPassword })
          .from(backupConfigs)
          .where(inArray(backupConfigs.id, ids))
          .catch(() => [])
      : [];
    restoreDefaults.databaseConnection.hasSavedPassword = rows.some((row) =>
      Boolean(row.dbPassword)
    );
  }
  const trackedByHistory = parsePeerArtifactPath(historyEntry.artifactPath)
    ? await listPeerRunObjectKeysByHistory([historyEntry.id]).catch(
        () => new Map<string, string[]>()
      )
    : new Map<string, string[]>();
  const deliveryRow = {
    ...historyEntry,
    trackedObjectKeys: trackedByHistory.get(historyEntry.id),
  };
  const deliveryState = deliveryStateForHistoryRow(deliveryRow);
  const deliveryError = deliveryErrorForHistoryRow(deliveryRow, deliveryState);
  const deliveryProgress = parsePeerArtifactPath(historyEntry.artifactPath)
    ? await getPeerRunObjectStats(historyEntry.id)
        .then((stats) =>
          stats.total > 0 ? { delivered: stats.acked, total: stats.total } : null
        )
        .catch(() => null)
    : null;

  const live =
    historyEntry.status === 'running'
      ? getLiveLogSnapshot('backup', historyEntry.id)
      : null;

  const payload: Record<string, unknown> = {
    ...redactHistoryEntry(historyEntry as unknown as Record<string, unknown>),
    artifactDamage: artifactDamageForRow(historyEntry),
    ...(live
      ? { logOutput: live.log, liveLog: true, livePhase: live.phase }
      : {}),
    deliveryState,
    deliveryError,
    deliveryProgress,
    // Legacy key the UI still reads; same reason.
    mailboxError: deliveryError,
    retryState: historyEntry.retryState ?? null,
    retryAt: historyEntry.retryAt ?? null,
    recoveredByHistoryId: historyEntry.recoveredByHistoryId ?? null,
    restoreDefaults,
  };

  if (logOpts) {
    const sourceLog = live ? live.log : historyEntry.logOutput;
    Object.assign(payload, logWindow(sourceLog, logOpts));
  }
  return payload;
}

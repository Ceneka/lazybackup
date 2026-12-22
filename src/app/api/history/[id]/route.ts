import { historyBackupConfigWith } from '@/lib/api/history-query';
import { redactHistoryEntry } from '@/lib/api/redact';
import { deliveryErrorForHistoryRow } from '@/lib/backup/history';
import { artifactDamageForRow } from '@/lib/backup/artifact-damage';
import {
  parseRestoreSnapshot,
  restoreDefaultsFromSnapshot,
} from '@/lib/backup/restore-snapshot';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { getLiveLogSnapshot } from '@/lib/events/run-live-log';
import { deliveryStateForHistoryRow, parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { listPeerRunObjectKeysByHistory, getPeerRunObjectStats } from '@/lib/peer/run-objects';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/history/[id] - Get a specific backup history entry
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    
    // Fetch the specific history entry with related data
    const historyEntry = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      with: {
        backupConfig: historyBackupConfigWith,
      },
    });
    
    if (!historyEntry) {
      return NextResponse.json(
        { error: 'Backup history entry not found' },
        { status: 404 }
      );
    }
    
    const snapshot = parseRestoreSnapshot(historyEntry.configSnapshot);
    const restoreDefaults = historyEntry.backupConfig
      ? restoreDefaultsFromSnapshot(snapshot, historyEntry.backupConfig)
      : null;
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
            stats.total > 0
              ? { delivered: stats.acked, total: stats.total }
              : null
          )
          .catch(() => null)
      : null;

    const live =
      historyEntry.status === 'running'
        ? getLiveLogSnapshot('backup', historyEntry.id)
        : null;
    return NextResponse.json({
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
    });
  } catch (error) {
    console.error('Error fetching backup history entry:', error);
    return NextResponse.json(
      { error: 'Failed to fetch backup history entry' },
      { status: 500 }
    );
  }
}

// DELETE /api/history/[id] - Delete a specific backup history entry
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // Peer artifacts live on the friend's disk: queue a mailbox delete before
    // dropping the row, so the friend's storage is freed on the next sync.
    const existing = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      columns: { id: true, configId: true, artifactPath: true, artifactRemoved: true },
    });
    if (existing) {
      try {
        const { enqueuePeerDeleteForHistory } = await import('@/lib/peer/retention');
        await enqueuePeerDeleteForHistory(existing);
      } catch (peerError) {
        console.warn('Failed to queue peer delete for history entry:', peerError);
      }
    }

    // Delete the history entry
    const deletedHistoryEntry = await db
      .delete(backupHistory)
      .where(eq(backupHistory.id, id))
      .returning();
    
    if (deletedHistoryEntry.length === 0) {
      return NextResponse.json(
        { error: 'Backup history entry not found' },
        { status: 404 }
      );
    }

    const deletedConfigId =
      existing?.configId ?? deletedHistoryEntry[0]?.configId ?? null;
    try {
      const { cancelArchiveIndexJob } = await import('@/lib/backup/file-browser');
      const { removeArchiveIndex } = await import('@/lib/backup/archive-index');
      cancelArchiveIndexJob(id);
      await removeArchiveIndex(id);
    } catch (indexError) {
      console.warn('Failed to remove archive index cache:', indexError);
    }
    if (deletedConfigId) {
      try {
        const { markBackupDestinationSummaryDirty } = await import(
          '@/lib/backup/storage-stats'
        );
        markBackupDestinationSummaryDirty(deletedConfigId);
      } catch (dirtyError) {
        console.warn('Failed to mark destination summary dirty:', dirtyError);
      }
    }
    
    return NextResponse.json(
      { message: 'Backup history entry deleted successfully' }
    );
  } catch (error) {
    console.error('Error deleting backup history entry:', error);
    return NextResponse.json(
      { error: 'Failed to delete backup history entry' },
      { status: 500 }
    );
  }
}

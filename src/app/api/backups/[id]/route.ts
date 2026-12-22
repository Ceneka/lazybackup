import { redactBackup } from '@/lib/api/redact';
import {
  RemoteExecPermissionError,
  assertCanBackUpLocalSource,
  assertCanRetargetLifecycleCommands,
  assertCanSetLifecycleCommands,
  assertCanSetRestoreTestImage,
  resolveAuth,
} from '@/lib/auth';
import {
  BackupConfigReferenceError,
  assertBackupConfigReferences,
  buildBackupConfigUpdate,
} from '@/lib/backup/config-update';
import { findExactDestinationConflict } from '@/lib/backup/destination-guard';
import {
  LocalDestinationInvalidError,
  assertSavableLocalDestination,
  localSourceChangeRequiresRemoteExec,
} from '@/lib/backup/local-paths';
import {
  LinkedCopyValidationError,
  copyOfConfigIdChangeIssue,
} from '@/lib/backup/linked-copy';
import { assertLinkedCopyRules, assertParentCanKeepCopies } from '@/lib/backup/linked-copy-rules';
import { backupConfigUpdateSchema } from '@/lib/backup/schema';
import { assertTransferServersHaveKeys } from '@/lib/backup/assert-transfer-keys';
import { TransferKeyRequiredError } from '@/lib/backup/transfer-keys';
import { attachLastValidation } from '@/lib/backup/validate';
import { getLatestRun, listLatestRunsByConfig } from '@/lib/backup/latest-run';
import { formatCronExpression } from '@/lib/cron/format';
import { buildUpcomingEntry } from '@/lib/cron/next';
import { removeDedupCatalog } from '@/lib/dedup/catalog';
import { removeDedupIndexCache } from '@/lib/dedup/index-cache';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { scheduleBackup, stopBackup } from '@/lib/scheduler';
import { getAppTimezone } from '@/lib/settings/timezone';
import { eq, inArray } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const;

// GET /api/backups/:id - Get a backup configuration
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    // Get the backup configuration
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: backupWithEndpoints,
    });

    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const timeZone = await getAppTimezone();
    const isCopy = Boolean(config.copyOfConfigId);
    // Copies are triggered by their parent: no next run of their own.
    const upcoming = config.enabled && !isCopy
      ? buildUpcomingEntry(config, timeZone)
      : {
          ...buildUpcomingEntry(config, timeZone),
          nextRun: null,
          nextRunFormatted: null,
        };

    const redacted = attachLastValidation(
      redactBackup(config as unknown as Record<string, unknown>) as Record<string, unknown>
    );
    const latestRun = await getLatestRun(id);

    // Cheap parent + copies summaries so the detail page needs no extra calls.
    const parent = config.copyOfConfigId
      ? await db.query.backupConfigs.findFirst({
          where: eq(backupConfigs.id, config.copyOfConfigId),
          columns: { id: true, name: true },
        })
      : null;
    const copies = isCopy
      ? []
      : await db.query.backupConfigs.findMany({
          where: eq(backupConfigs.copyOfConfigId, id),
          with: backupWithEndpoints,
        });
    const copiesLatest = await listLatestRunsByConfig(copies.map((c) => c.id));

    return NextResponse.json({
      ...redacted,
      scheduleLabel: formatCronExpression(config.schedule),
      timezone: timeZone,
      nextRun: upcoming.nextRun,
      nextRunFormatted: upcoming.nextRunFormatted,
      latestRun,
      parent: parent ? { id: parent.id, name: parent.name } : null,
      copies: copies.map((copy) => ({
        ...(redactBackup(copy as unknown as Record<string, unknown>) as Record<
          string,
          unknown
        >),
        latestRun: copiesLatest.get(copy.id) ?? null,
      })),
    });
  } catch (error) {
    console.error('Failed to fetch backup configuration:', error);
    return NextResponse.json(
      { error: 'Failed to fetch backup configuration' },
      { status: 500 }
    );
  }
}

// PUT /api/backups/:id - Update a backup configuration
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const auth = await resolveAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();

    // Parse only the keys present in the body, then merge them over the stored
    // row: omitted = keep, null = clear, value = set.
    const input = backupConfigUpdateSchema.parse(body);

    const existing = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
    });
    if (!existing) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    // copyOfConfigId is set on create only: a copy cannot be re-parented.
    const copyChange = copyOfConfigIdChangeIssue(
      existing.copyOfConfigId,
      input.copyOfConfigId
    );
    if (copyChange) {
      return NextResponse.json(
        { error: 'Validation error', details: [copyChange] },
        { status: 400 }
      );
    }

    const { candidate, update } = buildBackupConfigUpdate(existing, input);

    assertSavableLocalDestination(candidate);
    await assertLinkedCopyRules({ ...candidate, copyId: id });
    await assertParentCanKeepCopies({ id, destinationKind: candidate.destinationKind });

    assertCanSetLifecycleCommands(auth, input, existing);
    assertCanSetRestoreTestImage(auth, input.restoreTestImage, existing.restoreTestImage);
    assertCanBackUpLocalSource(
      auth,
      localSourceChangeRequiresRemoteExec({ previous: existing, next: candidate })
    );
    const sourceEndpointChanged =
      candidate.sourceKind !== existing.sourceKind ||
      candidate.serverId !== existing.serverId;
    assertCanRetargetLifecycleCommands(
      auth,
      input,
      existing,
      sourceEndpointChanged
    );
    await assertBackupConfigReferences(candidate);
    await assertTransferServersHaveKeys(candidate);

    const conflictingBackup = await findExactDestinationConflict(
      candidate.destinationPath,
      id,
      {
        destinationKind: candidate.destinationKind,
        destinationServerId: candidate.destinationServerId,
        destinationS3ProfileId: candidate.destinationS3ProfileId,
        destinationPeerId: candidate.destinationPeerId,
      }
    );
    if (conflictingBackup) {
      return NextResponse.json(
        {
          error: `Destination path is already used by backup "${conflictingBackup.name}"`,
          conflictingBackup,
        },
        { status: 409 }
      );
    }

    // First stop any existing cron job
    stopBackup(id);

    // Update the backup configuration (clear stale validation)
    await db.update(backupConfigs)
      .set({
        ...update,
        lastValidatedAt: null,
        lastValidationOk: null,
        lastValidationChecks: null,
        updatedAt: new Date(),
      })
      .where(eq(backupConfigs.id, id));

    // Get the updated configuration with server details
    const updatedConfig = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: backupWithEndpoints,
    });

    if (!updatedConfig) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    // Reschedule the backup if enabled (copies are triggered by their parent).
    if (updatedConfig.enabled && !updatedConfig.copyOfConfigId) {
      await scheduleBackup(updatedConfig);
    }

    const redacted = attachLastValidation(
      redactBackup(updatedConfig as unknown as Record<string, unknown>) as Record<
        string,
        unknown
      >
    );

    return NextResponse.json(redacted);
  } catch (error) {
    console.error('Failed to update backup configuration:', error);

    if (error instanceof BackupConfigReferenceError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    if (error instanceof LinkedCopyValidationError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    if (error instanceof TransferKeyRequiredError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    if (error instanceof LocalDestinationInvalidError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    if (error instanceof RemoteExecPermissionError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to update backup configuration' },
      { status: 500 }
    );
  }
}

// DELETE /api/backups/:id - Delete a backup configuration
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    // First stop any existing cron job
    stopBackup(id);

    // Copies are re-parented to this config (FK cascade). Delete them first so
    // their peer artifacts are queued for deletion too. The explicit delete also
    // covers connections where SQLite FK enforcement is off.
    const copies = await db.query.backupConfigs.findMany({
      where: eq(backupConfigs.copyOfConfigId, id),
      columns: { id: true },
    });
    const historyIdsBeforeDelete = await db
      .select({ id: backupHistory.id })
      .from(backupHistory)
      .where(inArray(backupHistory.configId, [id, ...copies.map((copy) => copy.id)]));
    for (const copy of copies) {
      stopBackup(copy.id);
      try {
        const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention');
        await enqueuePeerDeletesForConfig(copy.id);
      } catch (peerError) {
        console.warn('Failed to queue peer deletes for linked copy:', peerError);
      }
    }
    if (copies.length > 0) {
      await db
        .delete(backupConfigs)
        .where(eq(backupConfigs.copyOfConfigId, id));
    }

    // Peer artifacts live on the friend's disk: queue deletes for every object
    // this config left there before its history rows cascade away.
    try {
      const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention');
      await enqueuePeerDeletesForConfig(id);
    } catch (peerError) {
      console.warn('Failed to queue peer deletes for backup config:', peerError);
    }

    // Delete the backup configuration
    await db.delete(backupConfigs).where(eq(backupConfigs.id, id));

    try {
      const { cancelArchiveIndexJob } = await import('@/lib/backup/file-browser');
      const { removeArchiveIndex } = await import('@/lib/backup/archive-index');
      for (const row of historyIdsBeforeDelete) {
        cancelArchiveIndexJob(row.id);
        await removeArchiveIndex(row.id);
      }
    } catch (indexError) {
      console.warn('Failed to remove archive index cache:', indexError);
    }

    try {
      await removeDedupCatalog(id);
      for (const copy of copies) await removeDedupCatalog(copy.id);
    } catch (catalogError) {
      console.warn('Failed to remove dedup source catalog:', catalogError);
    }

    try {
      await removeDedupIndexCache(id);
      for (const copy of copies) await removeDedupIndexCache(copy.id);
    } catch (cacheError) {
      console.warn('Failed to remove dedup index cache:', cacheError);
    }

    try {
      const { markBackupDestinationSummaryDirty } = await import(
        '@/lib/backup/storage-stats'
      );
      markBackupDestinationSummaryDirty(id);
      for (const copy of copies) markBackupDestinationSummaryDirty(copy.id);
    } catch (dirtyError) {
      console.warn('Failed to mark destination summary dirty:', dirtyError);
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete backup configuration:', error);
    return NextResponse.json(
      { error: 'Failed to delete backup configuration' },
      { status: 500 }
    );
  }
}

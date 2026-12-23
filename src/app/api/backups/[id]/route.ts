import { redactBackup } from '@/lib/api/redact';
import {
  RemoteExecPermissionError,
  resolveAuth,
} from '@/lib/auth';
import {
  BackupConfigReferenceError,
} from '@/lib/backup/config-update';
import {
  BackupConfigNotFoundError,
  DestinationConflictError,
} from '@/lib/backup/config-errors';
import { deleteBackupConfig } from '@/lib/backup/delete-config';
import {
  LocalDestinationInvalidError,
} from '@/lib/backup/local-paths';
import { LinkedCopyValidationError } from '@/lib/backup/linked-copy';
import { TransferKeyRequiredError } from '@/lib/backup/transfer-keys';
import { attachLastValidation } from '@/lib/backup/validate';
import { updateBackupConfig } from '@/lib/backup/update-config';
import { getLatestRun, listLatestRunsByConfig } from '@/lib/backup/latest-run';
import { formatCronExpression } from '@/lib/cron/format';
import { buildUpcomingEntry } from '@/lib/cron/next';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { getAppTimezone } from '@/lib/settings/timezone';
import { eq } from 'drizzle-orm';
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
    const updatedConfig = await updateBackupConfig(id, body, auth);
    const redacted = attachLastValidation(
      redactBackup(updatedConfig as unknown as Record<string, unknown>) as Record<
        string,
        unknown
      >
    );
    return NextResponse.json(redacted);
  } catch (error) {
    console.error('Failed to update backup configuration:', error);

    if (error instanceof BackupConfigNotFoundError) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    if (error instanceof DestinationConflictError) {
      return NextResponse.json(
        {
          error: error.message,
          conflictingBackup: error.conflictingBackup,
        },
        { status: 409 }
      );
    }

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
    await deleteBackupConfig(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete backup configuration:', error);
    if (error instanceof BackupConfigNotFoundError) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to delete backup configuration' },
      { status: 500 }
    );
  }
}

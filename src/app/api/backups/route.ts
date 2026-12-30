import { redactBackup } from '@/lib/api/redact';
import {
  RemoteExecPermissionError,
  resolveAuth,
} from '@/lib/auth';
import {
  BackupConfigReferenceError,
} from '@/lib/backup/config-update';
import { DestinationConflictError } from '@/lib/backup/config-errors';
import { createBackupConfig } from '@/lib/backup/create-config';
import {
  LocalDestinationInvalidError,
} from '@/lib/backup/local-paths';
import { LinkedCopyValidationError } from '@/lib/backup/linked-copy';
import { TransferKeyRequiredError } from '@/lib/backup/transfer-keys';
import { attachLastValidation } from '@/lib/backup/validate';
import {
  listLastSuccessEndByConfig,
  listLatestRunsByConfig,
  listRecentRunsByConfig,
} from '@/lib/backup/latest-run';
import { buildUpcomingEntry } from '@/lib/cron/next';
import { isBackupOverdue } from '@/lib/cron/overdue';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { getAppTimezone } from '@/lib/settings/timezone';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// GET /api/backups - List all backup configurations
export async function GET() {
  try {
    const [configs, timeZone] = await Promise.all([
      db.query.backupConfigs.findMany({
        with: {
          server: true,
          destinationServer: true,
          sourceS3Profile: true,
          destinationS3Profile: true,
          destinationPeer: true,
          sourceGitRepo: true,
        },
      }),
      getAppTimezone(),
    ]);
    const configIds = configs.map((c) => c.id);
    const [latestRuns, lastSuccessEnds, recentRuns] = await Promise.all([
      listLatestRunsByConfig(configIds),
      listLastSuccessEndByConfig(configIds),
      listRecentRunsByConfig(configIds),
    ]);
    const now = new Date();

    const nameById = new Map(configs.map((c) => [c.id, c.name]));
    const copiesByParent = new Map<string, typeof configs>();
    for (const config of configs) {
      if (!config.copyOfConfigId) continue;
      const list = copiesByParent.get(config.copyOfConfigId) ?? [];
      list.push(config);
      copiesByParent.set(config.copyOfConfigId, list);
    }

    return NextResponse.json(
      configs.map((c) => {
        const upcoming = buildUpcomingEntry(c, timeZone);
        const latestRun = latestRuns.get(c.id) ?? null;
        const isCopy = Boolean(c.copyOfConfigId);
        // Same rule as the Status page: no successful run since the schedule
        // expected one, or a run that looks hung. Copies (triggered by their parent, no schedule of their own) never are.
        const overdue = isBackupOverdue(
          c,
          { latestRun, lastSuccessEndedAt: lastSuccessEnds.get(c.id) ?? null },
          now,
          timeZone
        );
        const childCopies = copiesByParent.get(c.id) ?? [];
        return {
          ...attachLastValidation(
            redactBackup(c as unknown as Record<string, unknown>) as Record<string, unknown>
          ),
          scheduleLabel: upcoming.scheduleLabel,
          timezone: timeZone,
          nextRun: c.enabled && !isCopy ? upcoming.nextRun : null,
          nextRunFormatted: c.enabled && !isCopy ? upcoming.nextRunFormatted : null,
          latestRun,
          recentRuns: recentRuns.get(c.id) ?? [],
          overdue,
          parentName: c.copyOfConfigId
            ? nameById.get(c.copyOfConfigId) ?? null
            : null,
          copies:
            childCopies.length > 0
              ? childCopies.map((child) => ({
                  id: child.id,
                  name: child.name,
                  enabled: child.enabled,
                  destinationKind: child.destinationKind,
                  destinationServerId: child.destinationServerId,
                  destinationS3ProfileId: child.destinationS3ProfileId,
                  destinationPeerId: child.destinationPeerId,
                  destinationPath: child.destinationPath,
                  latestRun: latestRuns.get(child.id) ?? null,
                }))
              : [],
        };
      })
    );
  } catch (error) {
    console.error('Failed to fetch backup configurations:', error);
    return NextResponse.json(
      { error: 'Failed to fetch backup configurations' },
      { status: 500 }
    );
  }
}

// POST /api/backups - Create a new backup configuration
export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const completeConfig = await createBackupConfig(body, auth);

    return NextResponse.json(
      completeConfig
        ? attachLastValidation(
            redactBackup(completeConfig as unknown as Record<string, unknown>) as Record<
              string,
              unknown
            >
          )
        : completeConfig,
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create backup configuration:', error);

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
      { error: 'Failed to create backup configuration' },
      { status: 500 }
    );
  }
}

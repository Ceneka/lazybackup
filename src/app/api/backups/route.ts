import { redactBackup } from '@/lib/api/redact';
import {
  RemoteExecPermissionError,
  assertCanBackUpLocalSource,
  assertCanSetLifecycleCommands,
  assertCanSetRestoreTestImage,
  resolveAuth,
} from '@/lib/auth';
import {
  BackupConfigReferenceError,
  assertBackupConfigReferences,
} from '@/lib/backup/config-update';
import { findExactDestinationConflict } from '@/lib/backup/destination-guard';
import {
  LocalDestinationInvalidError,
  assertSavableLocalDestination,
  localSourceRequiresRemoteExec,
} from '@/lib/backup/local-paths';
import { LinkedCopyValidationError } from '@/lib/backup/linked-copy';
import { assertLinkedCopyRules } from '@/lib/backup/linked-copy-rules';
import { backupConfigSchema } from '@/lib/backup/schema';
import { assertTransferServersHaveKeys } from '@/lib/backup/assert-transfer-keys';
import { TransferKeyRequiredError } from '@/lib/backup/transfer-keys';
import { attachLastValidation } from '@/lib/backup/validate';
import { listLatestRunsByConfig } from '@/lib/backup/latest-run';
import { buildUpcomingEntry } from '@/lib/cron/next';
import { isBackupOverdue } from '@/lib/cron/overdue';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { getAppTimezone } from '@/lib/settings/timezone';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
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

// GET /api/backups - List all backup configurations
export async function GET() {
  try {
    const [configs, timeZone] = await Promise.all([
      db.query.backupConfigs.findMany({
        with: backupWithEndpoints,
      }),
      getAppTimezone(),
    ]);
    const latestRuns = await listLatestRunsByConfig(configs.map((c) => c.id));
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
        // Same rule as the Status page; a run in progress is not overdue, and
        // copies (triggered by their parent, no schedule of their own) never are.
        const overdue = isBackupOverdue(c, latestRun, now, timeZone);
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

    // Validate the request body. Linked copies omit the schedule (the parent
    // triggers them); the schema stores a placeholder for that case.
    const validatedData = backupConfigSchema.parse(body);
    assertSavableLocalDestination(validatedData);
    await assertLinkedCopyRules(validatedData);
    await assertBackupConfigReferences(validatedData);
    assertCanSetLifecycleCommands(auth, validatedData);
    assertCanSetRestoreTestImage(auth, validatedData.restoreTestImage);
    assertCanBackUpLocalSource(
      auth,
      localSourceRequiresRemoteExec(validatedData)
    );
    await assertTransferServersHaveKeys(validatedData);

    const conflictingBackup = await findExactDestinationConflict(
      validatedData.destinationPath,
      undefined,
      {
        destinationKind: validatedData.destinationKind,
        destinationServerId: validatedData.destinationServerId,
        destinationS3ProfileId: validatedData.destinationS3ProfileId,
        destinationPeerId: validatedData.destinationPeerId,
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

    // Create a new backup configuration
    const newConfig = {
      id: nanoid(),
      ...validatedData,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Insert the backup configuration into the database
    await db.insert(backupConfigs).values(newConfig);

    // Get the complete configuration with server details
    const completeConfig = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, newConfig.id),
      with: backupWithEndpoints,
    });

    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }

    const { scheduleBackup } = await import('@/lib/scheduler');

    // Schedule the backup if enabled
    if (completeConfig && completeConfig.enabled) {
      await scheduleBackup(completeConfig);
    }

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

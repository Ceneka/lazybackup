import type { AuthPermissionView } from '@/lib/auth/permissions';
import {
  assertCanBackUpLocalSource,
  assertCanSetContainerStops,
  assertCanSetLifecycleCommands,
  assertCanSetRestoreTestImage,
} from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { scheduleBackup } from '@/lib/scheduler';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import {
  assertBackupConfigReferences,
} from './config-update';
import { DestinationConflictError } from './config-errors';
import { findExactDestinationConflict } from './destination-guard';
import {
  assertSavableLocalDestination,
  localSourceRequiresRemoteExec,
} from './local-paths';
import { assertLinkedCopyRules } from './linked-copy-rules';
import { backupConfigSchema } from './schema';
import { assertTransferServersHaveKeys } from './assert-transfer-keys';

export const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const;

/**
 * Validate a create body with the same rules as POST /api/backups (schema,
 * destination guard, references, permissions, transfer keys).
 */
export async function validateNewBackupConfig(body: unknown, auth: AuthPermissionView) {
  const validatedData = backupConfigSchema.parse(body);
  assertSavableLocalDestination(validatedData);
  await assertLinkedCopyRules(validatedData);
  await assertBackupConfigReferences(validatedData);
  assertCanSetLifecycleCommands(auth, validatedData);
  assertCanSetContainerStops(auth, {
    stopContainers: validatedData.stopContainers,
    stopVolumeContainers: validatedData.stopVolumeContainers,
  });
  assertCanSetRestoreTestImage(auth, validatedData.restoreTestImage);
  assertCanBackUpLocalSource(auth, localSourceRequiresRemoteExec(validatedData));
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
  if (conflictingBackup) throw new DestinationConflictError(conflictingBackup);
  return validatedData;
}

export type ValidatedNewBackup = Awaited<ReturnType<typeof validateNewBackupConfig>>;

export function newBackupRow(validatedData: ValidatedNewBackup, now = new Date()) {
  return {
    id: nanoid(),
    ...validatedData,
    createdAt: now,
    updatedAt: now,
  };
}

export async function insertNewBackupRows(
  rows: ReturnType<typeof newBackupRow>[]
): Promise<void> {
  if (rows.length === 1) {
    await db.insert(backupConfigs).values(rows[0]);
    return;
  }
  await db.transaction(async (tx) => {
    for (const row of rows) {
      await tx.insert(backupConfigs).values(row);
    }
  });
}

export async function loadCompleteBackupConfig(id: string) {
  return db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: backupWithEndpoints,
  });
}

export async function scheduleCreatedBackup(
  completeConfig: Awaited<ReturnType<typeof loadCompleteBackupConfig>>
) {
  if (completeConfig?.enabled) {
    await scheduleBackup(completeConfig);
  }
  return completeConfig;
}

/** Create a backup configuration after the same checks as POST /api/backups. */
export async function createBackupConfig(body: unknown, auth: AuthPermissionView) {
  const validatedData = await validateNewBackupConfig(body, auth);
  const newConfig = newBackupRow(validatedData);
  await insertNewBackupRows([newConfig]);
  const completeConfig = await loadCompleteBackupConfig(newConfig.id);
  return scheduleCreatedBackup(completeConfig);
}

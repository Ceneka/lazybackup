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

/** Create a backup configuration after the same checks as POST /api/backups. */
export async function createBackupConfig(body: unknown, auth: AuthPermissionView) {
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

  const newConfig = {
    id: nanoid(),
    ...validatedData,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(backupConfigs).values(newConfig);

  const completeConfig = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, newConfig.id),
    with: backupWithEndpoints,
  });
  if (completeConfig?.enabled) {
    await scheduleBackup(completeConfig);
  }
  return completeConfig;
}

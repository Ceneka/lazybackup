import type { AuthPermissionView } from '@/lib/auth/permissions';
import {
  assertCanBackUpLocalSource,
  assertCanRetargetContainerStops,
  assertCanRetargetLifecycleCommands,
  assertCanSetContainerStops,
  assertCanSetLifecycleCommands,
  assertCanSetRestoreTestImage,
} from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { scheduleBackup, stopBackup } from '@/lib/scheduler';
import { eq } from 'drizzle-orm';
import {
  assertBackupConfigReferences,
  buildBackupConfigUpdate,
} from './config-update';
import {
  BackupConfigNotFoundError,
  DestinationConflictError,
} from './config-errors';
import { backupWithEndpoints } from './create-config';
import { findExactDestinationConflict } from './destination-guard';
import { normalizeDestinationPathForCompare } from './destination';
import {
  assertSavableLocalDestination,
  localSourceChangeRequiresRemoteExec,
} from './local-paths';
import { assertLinkedCopyRules, assertParentCanKeepCopies } from './linked-copy-rules';
import {
  LinkedCopyValidationError,
  copyOfConfigIdChangeIssue,
} from './linked-copy';
import { backupConfigUpdateSchema } from './schema';
import { assertTransferServersHaveKeys } from './assert-transfer-keys';

/** Partial PUT merge (omitted keeps, null clears) with every REST check. */
export async function updateBackupConfig(
  id: string,
  body: unknown,
  auth: AuthPermissionView
) {
  const input = backupConfigUpdateSchema.parse(body);

  const existing = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
  });
  if (!existing) throw new BackupConfigNotFoundError(id);

  const copyChange = copyOfConfigIdChangeIssue(existing.copyOfConfigId, input.copyOfConfigId);
  if (copyChange) throw new LinkedCopyValidationError([copyChange]);

  const { candidate, update } = buildBackupConfigUpdate(existing, input);

  assertSavableLocalDestination(candidate);
  await assertLinkedCopyRules({ ...candidate, copyId: id });
  await assertParentCanKeepCopies({ id, destinationKind: candidate.destinationKind });

  assertCanSetLifecycleCommands(auth, input, existing);
  assertCanSetContainerStops(
    auth,
    {
      stopContainers: candidate.stopContainers,
      stopVolumeContainers: candidate.stopVolumeContainers,
    },
    {
      stopContainers: existing.stopContainers,
      stopVolumeContainers: existing.stopVolumeContainers,
    }
  );
  assertCanSetRestoreTestImage(auth, input.restoreTestImage, existing.restoreTestImage);
  assertCanBackUpLocalSource(
    auth,
    localSourceChangeRequiresRemoteExec({ previous: existing, next: candidate })
  );
  const sourceEndpointChanged =
    candidate.sourceKind !== existing.sourceKind ||
    candidate.serverId !== existing.serverId;
  assertCanRetargetLifecycleCommands(auth, input, existing, sourceEndpointChanged);
  assertCanRetargetContainerStops(
    auth,
    {
      stopContainers: candidate.stopContainers,
      stopVolumeContainers: candidate.stopVolumeContainers,
    },
    {},
    sourceEndpointChanged
  );
  await assertBackupConfigReferences(candidate);
  await assertTransferServersHaveKeys(candidate);

  // A pre-existing overlap (two configs saved before destinations were
  // compared by physical endpoint) must not block edits that leave the
  // destination alone. Only a changed destination goes through the guard.
  const destinationKind = candidate.destinationKind || 'local';
  const destinationUnchanged =
    (existing.destinationKind || 'local') === destinationKind &&
    existing.destinationServerId === candidate.destinationServerId &&
    existing.destinationS3ProfileId === candidate.destinationS3ProfileId &&
    existing.destinationPeerId === candidate.destinationPeerId &&
    normalizeDestinationPathForCompare({
      destinationKind,
      destinationPath: existing.destinationPath,
    }) ===
      normalizeDestinationPathForCompare({
        destinationKind,
        destinationPath: candidate.destinationPath,
      });
  if (!destinationUnchanged) {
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
    if (conflictingBackup) throw new DestinationConflictError(conflictingBackup);
  }

  stopBackup(id);
  await db
    .update(backupConfigs)
    .set({
      ...update,
      lastValidatedAt: null,
      lastValidationOk: null,
      lastValidationChecks: null,
      updatedAt: new Date(),
    })
    .where(eq(backupConfigs.id, id));

  const updatedConfig = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: backupWithEndpoints,
  });
  if (!updatedConfig) throw new BackupConfigNotFoundError(id);

  if (updatedConfig.enabled && !updatedConfig.copyOfConfigId) {
    await scheduleBackup(updatedConfig);
  }
  return updatedConfig;
}

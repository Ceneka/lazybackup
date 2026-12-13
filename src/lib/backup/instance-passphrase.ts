import { expandLocalPath, isUnderBackupStoragePath } from './local-paths';

/**
 * Runtime and save-time rule for LazyBackup instance archives: an archive on a
 * non-local destination (server, S3, Bro) is only protected by its passphrase
 * wrap, and a local destination outside BACKUP_STORAGE_PATH is not a trusted
 * destination either. Keep the wording stable: the API, validation page and
 * failed run all surface the same message.
 */
export const INSTANCE_PASSPHRASE_REQUIRED_MESSAGE =
  'Instance backups require an archive passphrase unless the destination is local and under BACKUP_STORAGE_PATH';

/**
 * Whether this destination needs the passphrase wrap, independently of whether
 * one is configured. `localDestination` is the resolved destination (the
 * version subfolder is fine: it lives under the same root).
 */
export function instanceDestinationNeedsPassphrase(
  destinationKind: string | null | undefined,
  localDestination: string | null | undefined
): boolean {
  if ((destinationKind || 'local') !== 'local') return true;
  if (!localDestination?.trim()) return true;
  try {
    return !isUnderBackupStoragePath(expandLocalPath(localDestination));
  } catch {
    // An unresolvable path cannot be proven trusted.
    return true;
  }
}

/** True when the instance backup needs a passphrase and none is stored/provided. */
export function instanceBackupNeedsPassphrase(input: {
  instanceBackupPassphrase?: string | null;
  destinationKind?: string | null;
  localDestination?: string | null;
}): boolean {
  if (input.instanceBackupPassphrase?.trim()) return false;
  return instanceDestinationNeedsPassphrase(
    input.destinationKind,
    input.localDestination
  );
}

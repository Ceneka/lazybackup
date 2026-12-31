/** Container hints shared with client components, so no Node imports here. */

export const CONTAINER_LOCAL_SOURCE_HINT =
  'This is a folder inside the LazyBackup container, not on the host machine. To back up a folder of the machine, mount it (for example -v /srv/data:/source/data:ro) or add the machine as a Server over SSH.';

export function localSourceNotAccessibleMessage(
  sourcePath: string,
  inContainer: boolean
): string {
  const base = `Not accessible: ${sourcePath}`;
  return inContainer ? `${base}. ${CONTAINER_LOCAL_SOURCE_HINT}` : base;
}

export const CONTAINER_LOCAL_DESTINATION_WARNING =
  'This destination is inside the LazyBackup container and not under BACKUP_STORAGE_PATH. Files saved here can disappear when the container is recreated. Use a path under BACKUP_STORAGE_PATH, or mount a host folder there.';

export const CONTAINER_RESTORE_TARGET_WARNING =
  'This restore target is inside the LazyBackup container, not on a mounted volume. Restored files can disappear when the container is recreated. Restore to a mounted folder (for example under /backups) or onto an SSH server instead.';

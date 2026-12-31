/** Shared with client components, so no Node imports here. */

export const RESTRICTED_SHELL_MESSAGE =
  'This server gives SSH access without a full shell (for example Hetzner Storage Box or rsync.net). LazyBackup cannot use it directly yet. Mount it on a machine (SSHFS or SMB) and use the mounted folder instead.';

export const RESTRICTED_SHELL_DOCS_URL =
  'https://github.com/Ceneka/lazybackup/blob/main/docs/troubleshooting.md#hetzner-storage-box-and-rsyncnet';

export function isRestrictedShellMessage(message: string | null | undefined): boolean {
  return Boolean(message && message.includes('gives SSH access without a full shell'));
}

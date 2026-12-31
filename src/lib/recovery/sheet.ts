/**
 * Plain-text recovery sheet for an instance backup: where the archive lives
 * and what is needed to rebuild the instance. No secrets are ever written here.
 */

export type RecoverySheetInput = {
  backupName: string;
  destinationKind?: string | null;
  destinationPath: string;
  enableVersioning?: boolean | null;
  /** True when the backup stores a `.tar.gz.age` passphrase wrap. */
  passphraseWrapped?: boolean | null;
  destinationS3Profile?: {
    endpoint: string;
    bucket: string;
    region?: string | null;
  } | null;
  destinationServer?: {
    host: string;
    port: number;
    username: string;
  } | null;
  destinationPeer?: { name?: string | null } | null;
  env?: Record<string, string | undefined>;
  now?: Date;
};

function presentName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Non-default environment settings worth keeping when the instance is recreated. */
export function relevantEnvironmentLines(
  env: Record<string, string | undefined> = process.env
): string[] {
  const lines: string[] = [];
  const value = (name: string) => presentName(env[name]);
  const equalsDefault = (name: string, fallback: string) => {
    const current = value(name);
    return current === null || current === fallback;
  };

  if (!equalsDefault('DATABASE_URL', 'file:./data.db')) lines.push(`DATABASE_URL=${value('DATABASE_URL')}`);
  if (!equalsDefault('BACKUP_STORAGE_PATH', './backups')) {
    lines.push(`BACKUP_STORAGE_PATH=${value('BACKUP_STORAGE_PATH')}`);
  }
  if (!equalsDefault('SSH_KEYS_PATH', '~/.ssh')) lines.push(`SSH_KEYS_PATH=${value('SSH_KEYS_PATH')}`);
  if (value('TMPDIR')) lines.push(`TMPDIR=${value('TMPDIR')}`);
  if (value('LAZYBACKUP_KNOWN_HOSTS')) {
    lines.push(`LAZYBACKUP_KNOWN_HOSTS=${value('LAZYBACKUP_KNOWN_HOSTS')}`);
  }
  if (value('AUTH_COOKIE_SECURE') === 'true') lines.push('AUTH_COOKIE_SECURE=true');
  if (value('ENABLE_HSTS') === 'true') lines.push('ENABLE_HSTS=true');
  if (value('AUTH_TRUST_PROXY') === 'true') lines.push('AUTH_TRUST_PROXY=true');
  if (value('AUTH_PUBLIC_URL')) lines.push(`AUTH_PUBLIC_URL=${value('AUTH_PUBLIC_URL')}`);
  if (value('ALLOW_ARBITRARY_LOCAL_PATHS') === 'true') lines.push('ALLOW_ARBITRARY_LOCAL_PATHS=true');
  if (value('ALLOW_PRIVATE_S3_ENDPOINTS') === 'true') lines.push('ALLOW_PRIVATE_S3_ENDPOINTS=true');
  if (value('ALLOW_PRIVATE_PEER_URLS') === 'true') lines.push('ALLOW_PRIVATE_PEER_URLS=true');
  if (value('ALLOW_LAN_WEBHOOKS') === 'false') lines.push('ALLOW_LAN_WEBHOOKS=false');
  if (value('DISK_PREFLIGHT') === 'warn') lines.push('DISK_PREFLIGHT=warn');
  if (value('DEDUP_ARCHIVE_STAGING') && !equalsDefault('DEDUP_ARCHIVE_STAGING', 'auto')) {
    lines.push(`DEDUP_ARCHIVE_STAGING=${value('DEDUP_ARCHIVE_STAGING')}`);
  }
  return lines;
}

export function recoverySheetSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'backup';
}

export function recoverySheetFileName(name: string): string {
  return `lazybackup-recovery-sheet-${recoverySheetSlug(name)}.txt`;
}

export function buildRecoverySheet(input: RecoverySheetInput): string {
  const kind = input.destinationKind || 'local';
  const wrapped = input.passphraseWrapped === true;
  const archivePattern = wrapped
    ? 'lazybackup-instance-<timestamp>.tar.gz.age'
    : 'lazybackup-instance-<timestamp>.tar.gz';
  const versionNote = input.enableVersioning
    ? 'Each run is in its own version folder (YYYY-MM-DD_HH-mm-ss) below this location; pick the newest complete one.'
    : 'The archive is directly in this location.';

  const location: string[] = [];
  let storageNeeds: string;
  if (kind === 's3') {
    const profile = input.destinationS3Profile;
    location.push(`  Endpoint: ${profile?.endpoint ?? '(see the S3 profile in LazyBackup)'}`);
    location.push(`  Bucket: ${profile?.bucket ?? '(see the S3 profile in LazyBackup)'}`);
    location.push(`  Prefix: ${presentName(input.destinationPath) ?? '(whole bucket)'}`);
    location.push(`  File name: ${archivePattern}`);
    if (input.enableVersioning) location.push(`  ${versionNote}`);
    else location.push('  The archive is directly in this prefix.');
    storageNeeds = 'the S3 access key and secret key for this bucket (type them on /recover; they are not stored in this sheet)';
  } else if (kind === 'server') {
    const server = input.destinationServer;
    const host = server
      ? `${server.username}@${server.host}:${server.port}`
      : '(the destination server in LazyBackup)';
    location.push(`  Server: ${host}`);
    location.push(`  Path: ${input.destinationPath}`);
    location.push(`  File name: ${archivePattern}`);
    if (input.enableVersioning) location.push(`  ${versionNote}`);
    else location.push('  The archive is directly in this folder.');
    storageNeeds = 'the SSH password or private key for this server (type it on /recover; it is not stored in this sheet)';
  } else if (kind === 'peer') {
    const friend = presentName(input.destinationPeer?.name) ?? 'your Bro Space friend';
    location.push(`  Bro Space friend: ${friend}`);
    location.push('  Your friend\'s computer holds the archive. Use the Bro Space recovery kit saved from Settings → Bro Space.');
    storageNeeds = 'the Bro Space recovery kit (starts with lbrk1.) and the friend\'s LazyBro online with this instance reachable at the same address';
  } else {
    location.push(`  Path: ${input.destinationPath}`);
    location.push(`  File name: ${archivePattern}`);
    if (input.enableVersioning) location.push(`  ${versionNote}`);
    else location.push('  The archive is directly in this folder.');
    location.push('  This path is on the LazyBackup host itself: this copy dies with the machine. Copy the archive somewhere else.');
    storageNeeds = 'access to the archive file (upload it on /recover)';
  }

  const envLines = relevantEnvironmentLines(input.env);
  const generated = (input.now ?? new Date()).toISOString();

  return [
    `LazyBackup recovery sheet: ${input.backupName}`,
    `Generated: ${generated}`,
    '',
    'This sheet has NO secrets. Keep it with your archive passphrase and storage keys, not instead of them.',
    '',
    'WHAT YOU NEED',
    `- The instance archive (${archivePattern}).`,
    wrapped
      ? '- The archive passphrase you set on this backup. It is not inside the archive.'
      : '- No archive passphrase is needed for this archive (it is not passphrase-wrapped).',
    `- Storage access: ${storageNeeds}.`,
    '- The old LazyBackup app password, to sign in after recovery.',
    '- This sheet and the archive itself.',
    '',
    'WHERE THE ARCHIVE IS',
    `Destination type: ${kind}`,
    ...location,
    '',
    'ENVIRONMENT SETTINGS THAT DIFFER FROM DEFAULTS',
    ...(envLines.length > 0
      ? envLines.map((line) => `- ${line}`)
      : ['- None found when this sheet was made.']),
    '- Keep these settings when you recreate the container or process.',
    '',
    'HOW TO RECOVER',
    '1. Install LazyBackup on the new host. It must be a fresh install (no backups, at most one friend).',
    '2. Open /recover and choose Upload an archive, From S3 storage, From a server (SSH), or From a friend.',
    '3. Type the connection fields if needed and list or upload the archive above. If your S3 storage is on your local network, tick "This storage is on my local network".',
    '4. Enter the archive passphrase when asked.',
    '5. Restart LazyBackup to apply the restored database.',
    '6. Sign in with the old app password and check your backups and connections.',
    '7. Once the old instance is off for good, press Resume schedules in the banner.',
    '',
    'Manual restore without the /recover page is described in docs/install.md ("Restore an instance by hand").',
    '',
  ].join('\n');
}

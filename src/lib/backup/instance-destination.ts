/** True when an instance archive is stored on this host. */
export function isLocalInstanceBackupDestination(config: {
  sourceType: string;
  destinationKind: string;
}): boolean {
  return config.sourceType === 'lazybackup_instance' && config.destinationKind === 'local';
}

export const INSTANCE_LOCAL_DESTINATION_WARNING = {
  title: 'This copy dies with this machine',
  description:
    'If this machine dies, this copy dies with it. Choose S3 or another server as the destination, and keep the passphrase somewhere else.',
} as const;

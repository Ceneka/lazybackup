import {
  findExactConflictInList,
  type DestinationConflict,
  type DestinationEndpointOptions,
} from '@/lib/backup/destination';
import {
  listDestinationScopes,
  loadPhysicalDestinationEndpoint,
} from './destination-endpoints';

async function listDestinationConfigs() {
  return listDestinationScopes();
}

export async function findExactDestinationConflict(
  destinationPath: string,
  excludeConfigId?: string,
  options?: Omit<DestinationEndpointOptions, 'destinationPath'>
): Promise<DestinationConflict | null> {
  const configs = await listDestinationConfigs();
  let targetOptions = options;
  if (options) {
    const kind = options.destinationKind || 'local';
    const needsPhysical =
      (kind === 'server' &&
        !options.destinationServer &&
        Boolean(options.destinationServerId)) ||
      (kind === 's3' &&
        !options.destinationS3Profile &&
        Boolean(options.destinationS3ProfileId));
    if (needsPhysical) {
      const endpoint = await loadPhysicalDestinationEndpoint(options);
      targetOptions = { ...options, ...endpoint };
    }
  }
  return findExactConflictInList(configs, destinationPath, excludeConfigId, targetOptions);
}

import { db } from '@/lib/db';
import { s3Profiles, servers } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import type { DestinationConfigRef, EndpointKind } from './destination';

/** Non-secret server fields identifying a destination host. */
export type PhysicalServerInfo = {
  host: string;
  port: number;
  username: string;
};

/** Non-secret S3 profile fields identifying the physical bucket. */
export type PhysicalS3Info = {
  endpoint: string;
  bucket: string;
};

export type DestinationScopeRow = {
  id: string;
  name: string;
  destinationKind?: EndpointKind | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath: string;
  destinationServer?: PhysicalServerInfo | null;
  destinationS3Profile?: PhysicalS3Info | null;
};

export const destinationScopeColumns = {
  id: true,
  name: true,
  destinationKind: true,
  destinationServerId: true,
  destinationS3ProfileId: true,
  destinationPeerId: true,
  destinationPath: true,
} as const;

export const destinationScopeWith = {
  destinationServer: { columns: { host: true, port: true, username: true } },
  destinationS3Profile: { columns: { endpoint: true, bucket: true } },
} as const;

/** All backup configs with the non-secret fields needed to compare destinations. */
export async function listDestinationScopes(): Promise<DestinationScopeRow[]> {
  const rows = await db.query.backupConfigs.findMany({
    columns: destinationScopeColumns,
    with: destinationScopeWith,
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    destinationKind: row.destinationKind,
    destinationServerId: row.destinationServerId,
    destinationS3ProfileId: row.destinationS3ProfileId,
    destinationPeerId: row.destinationPeerId,
    destinationPath: row.destinationPath,
    destinationServer: row.destinationServer
      ? {
          host: row.destinationServer.host,
          port: row.destinationServer.port,
          username: row.destinationServer.username,
        }
      : null,
    destinationS3Profile: row.destinationS3Profile
      ? {
          endpoint: row.destinationS3Profile.endpoint,
          bucket: row.destinationS3Profile.bucket,
        }
      : null,
  }));
}

export function scopeToDestinationRef(scope: DestinationScopeRow): DestinationConfigRef {
  return {
    id: scope.id,
    name: scope.name,
    destinationKind: scope.destinationKind,
    destinationServerId: scope.destinationServerId,
    destinationS3ProfileId: scope.destinationS3ProfileId,
    destinationPeerId: scope.destinationPeerId,
    destinationPath: scope.destinationPath,
    destinationServer: scope.destinationServer,
    destinationS3Profile: scope.destinationS3Profile,
  };
}

/**
 * Load the non-secret physical endpoint details of a candidate destination
 * (never credentials). Used to compare a new/edited config against existing
 * ones before it is saved.
 */
export async function loadPhysicalDestinationEndpoint(options: {
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
}): Promise<{
  destinationServer?: PhysicalServerInfo | null;
  destinationS3Profile?: PhysicalS3Info | null;
}> {
  const kind = options.destinationKind || 'local';
  if (kind === 'server' && options.destinationServerId) {
    const row = await db.query.servers.findFirst({
      where: eq(servers.id, options.destinationServerId),
      columns: { host: true, port: true, username: true },
    });
    return {
      destinationServer: row
        ? { host: row.host, port: row.port, username: row.username }
        : null,
    };
  }
  if (kind === 's3' && options.destinationS3ProfileId) {
    const row = await db.query.s3Profiles.findFirst({
      where: eq(s3Profiles.id, options.destinationS3ProfileId),
      columns: { endpoint: true, bucket: true },
    });
    return {
      destinationS3Profile: row ? { endpoint: row.endpoint, bucket: row.bucket } : null,
    };
  }
  return {};
}

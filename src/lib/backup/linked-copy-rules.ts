import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import {
  LinkedCopyValidationError,
  linkedCopyRuleIssues,
  type LinkedCopyDestinationLike,
  type LinkedCopyParentLike,
} from './linked-copy';
import { loadPhysicalDestinationEndpoint } from './destination-endpoints';

export type LinkedCopyParentLookup = (
  id: string
) => Promise<LinkedCopyParentLike | null>;

/** Load a parent config plus the auth mode of its destination server. */
async function defaultParentLookup(id: string): Promise<LinkedCopyParentLike | null> {
  const row = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    columns: {
      id: true,
      name: true,
      copyOfConfigId: true,
      sourceType: true,
      destinationKind: true,
      destinationServerId: true,
      destinationS3ProfileId: true,
      destinationPeerId: true,
      destinationPath: true,
    },
    with: {
      destinationServer: { columns: { host: true, port: true, username: true, authType: true } },
      destinationS3Profile: { columns: { endpoint: true, bucket: true } },
    },
  });
  if (!row) return null;
  return {
    ...row,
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
    destinationServerAuthType: row.destinationServer?.authType ?? null,
  };
}

async function withPhysicalEndpoint<T extends LinkedCopyDestinationLike>(value: T): Promise<T> {
  const kind = value.destinationKind || 'local';
  if (kind !== 'server' && kind !== 's3') return value;
  if (kind === 'server' && (value.destinationServer || !value.destinationServerId)) return value;
  if (kind === 's3' && (value.destinationS3Profile || !value.destinationS3ProfileId)) return value;
  const endpoint = await loadPhysicalDestinationEndpoint({
    destinationKind: kind,
    destinationServerId: value.destinationServerId,
    destinationS3ProfileId: value.destinationS3ProfileId,
  });
  return { ...value, ...endpoint };
}

/**
 * Validate the linked-copy rules against the parent row:
 * parent exists, is not itself a copy, is not a Bro peer destination, is
 * readable over SSH key auth, and the copy lands somewhere else.
 */
export async function assertLinkedCopyRules(
  copy: LinkedCopyDestinationLike & { copyOfConfigId?: string | null; copyId?: string | null },
  lookup: LinkedCopyParentLookup = defaultParentLookup
): Promise<void> {
  const parentId = copy.copyOfConfigId?.trim();
  if (!parentId) return;
  if (copy.copyId && copy.copyId === parentId) {
    throw new LinkedCopyValidationError([
      { path: ['copyOfConfigId'], message: 'A backup cannot copy itself' },
    ]);
  }
  const parentRow = await lookup(parentId);
  const parent = parentRow ? await withPhysicalEndpoint(parentRow) : null;
  const copyWithEndpoint = await withPhysicalEndpoint(copy);
  const issues = linkedCopyRuleIssues({
    parent,
    copy: copyWithEndpoint,
    // Creating a copy rejects an instance parent; an existing copy stays editable.
    creating: !copy.copyId,
  });
  if (issues.length > 0) throw new LinkedCopyValidationError(issues);
}

/** A parent may not move to a Bro Space destination while it has copies (v1). */
export async function assertParentCanKeepCopies(config: {
  id: string;
  destinationKind?: string | null;
}): Promise<void> {
  if ((config.destinationKind || 'local') !== 'peer') return;
  const copies = await db.query.backupConfigs.findMany({
    where: eq(backupConfigs.copyOfConfigId, config.id),
    columns: { id: true },
  });
  if (copies.length > 0) {
    throw new LinkedCopyValidationError([
      {
        path: ['destinationKind'],
        message:
          'Cannot move a parent backup to a Bro Space destination while it has linked copies; delete the copies first',
      },
    ]);
  }
}

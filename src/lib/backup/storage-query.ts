import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { getCachedBackupDestinationSummary } from '@/lib/backup/storage-stats';
import { eq } from 'drizzle-orm';

export class BackupStorageNotFoundError extends Error {
  readonly status = 404;

  constructor() {
    super('Backup configuration not found');
    this.name = 'BackupStorageNotFoundError';
  }
}

export class BackupStorageRuntimeError extends Error {
  readonly status = 503;

  constructor() {
    super('Storage summary is only available in the Node.js runtime');
    this.name = 'BackupStorageRuntimeError';
  }
}

/** GET /api/backups/:id/storage payload (shared with MCP get_backup_storage). */
export async function getBackupStorageSummary(
  id: string,
  options: { refresh?: boolean } = {}
) {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
    throw new BackupStorageRuntimeError();
  }

  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: {
      destinationServer: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  });
  if (!config) throw new BackupStorageNotFoundError();

  return getCachedBackupDestinationSummary(
    {
      configId: config.id,
      destinationPath: config.destinationPath,
      destinationKind: config.destinationKind,
      destinationServerId: config.destinationServerId,
      destinationS3ProfileId: config.destinationS3ProfileId,
      destinationPeerId: config.destinationPeerId,
      destinationServer: config.destinationServer,
      destinationS3Profile: config.destinationS3Profile,
      destinationPeer: config.destinationPeer,
      destinationServerName: config.destinationServer?.name ?? null,
      destinationS3ProfileName: config.destinationS3Profile?.name ?? null,
      enableVersioning: config.enableVersioning,
      versionsToKeep: config.versionsToKeep,
      enableDedup: config.enableDedup,
    },
    { refresh: options.refresh === true }
  );
}

import { db } from '@/lib/db';
import { s3Profiles, servers } from '@/lib/db/schema';
import { parseS3ArtifactPath } from '@/lib/s3';
import { eq } from 'drizzle-orm';
import * as path from 'path';
import { removeVersionFolder, toS3ProfileConfig } from './destination-prep';
import { parseRestoreSnapshot } from './restore-snapshot';
import { parseVersionDirName } from './version-names';

/** Delete the version folder a failed or interrupted run left at its destination. */
export async function removeLeftoverVersion(run: {
  versionPath?: string | null;
  configSnapshot?: string | null;
}): Promise<void> {
  const snapshot = parseRestoreSnapshot(run.configSnapshot);
  if (!run.versionPath || !snapshot) return;
  if (parseVersionDirName(path.posix.basename(run.versionPath)) === null) return;

  if (snapshot.destinationKind === 'local') {
    await removeVersionFolder({ kind: 'local', path: run.versionPath });
  } else if (snapshot.destinationKind === 'server' && snapshot.destinationServerId) {
    const server = await db.query.servers.findFirst({
      where: eq(servers.id, snapshot.destinationServerId),
    });
    if (server) await removeVersionFolder({ kind: 'server', path: run.versionPath, server });
  } else if (snapshot.destinationKind === 's3' && snapshot.destinationS3ProfileId) {
    const row = await db.query.s3Profiles.findFirst({
      where: eq(s3Profiles.id, snapshot.destinationS3ProfileId),
    });
    const parsed = parseS3ArtifactPath(run.versionPath);
    if (row && parsed && parsed.bucket === row.bucket) {
      await removeVersionFolder({
        kind: 's3',
        prefix: parsed.key,
        profile: toS3ProfileConfig(row),
      });
    }
  }
}

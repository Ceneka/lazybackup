import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db as appDb } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';

/** A backup with stored runs that a vault key may be the only way to open. */
export type BackupNeedingKey = {
  configId: string;
  name: string;
  runs: number;
  /** Start of the newest such run (ISO). */
  latestRun: string;
};

type KeyLifetime = { status: string; updatedAt: Date };

/** `json_extract` throws on invalid JSON; legacy rows have none at all. */
const snapshotField = (field: string) =>
  sql`CASE WHEN json_valid(${backupHistory.configSnapshot})
    THEN json_extract(${backupHistory.configSnapshot}, ${`$.${field}`}) END`;

/**
 * Successful runs whose artifact still exists and is encrypted with the vault.
 * Instance archives are wrapped with their own passphrase instead.
 */
function storedEncryptedRuns() {
  return and(
    eq(backupHistory.status, 'success'),
    eq(backupHistory.artifactRemoved, false),
    isNotNull(backupHistory.artifactPath),
    sql`COALESCE(${snapshotField('sourceType')}, ${backupConfigs.sourceType}) <> 'lazybackup_instance'`,
    sql`(${backupHistory.artifactPath} LIKE '%.age'
      OR ${backupHistory.artifactPath} LIKE 'peer://%'
      OR ${snapshotField('enableEncryption')} = 1)`
  );
}

/**
 * Backups whose stored runs may need `key` (or any vault key when omitted).
 *
 * age files do not say which key opens them and runs do not record it, so this
 * errs on the safe side: a key that is no longer active cannot have encrypted
 * anything uploaded after its last change, everything older counts. There is
 * no lower bound, because an imported key can be older than its vault entry.
 */
export async function backupsNeedingKeys(
  key?: KeyLifetime,
  database: typeof appDb = appDb
): Promise<BackupNeedingKey[]> {
  // A run that reused an unchanged upload is as old as that upload.
  const encryptedAt = sql`COALESCE(${backupHistory.artifactUploadedAt}, ${backupHistory.startTime})`;
  const retiredAt =
    key && key.status !== 'active' ? Math.floor(key.updatedAt.getTime() / 1000) : null;
  const rows = await database
    .select({
      configId: backupHistory.configId,
      name: backupConfigs.name,
      runs: sql<number>`COUNT(*)`,
      latest: sql<number>`MAX(${backupHistory.startTime})`,
    })
    .from(backupHistory)
    .innerJoin(backupConfigs, eq(backupConfigs.id, backupHistory.configId))
    .where(
      and(
        storedEncryptedRuns(),
        retiredAt === null ? undefined : sql`${encryptedAt} <= ${retiredAt}`
      )
    )
    .groupBy(backupHistory.configId, backupConfigs.name)
    .orderBy(backupConfigs.name);
  return rows.map((row) => ({
    configId: row.configId,
    name: row.name,
    runs: Number(row.runs),
    latestRun: new Date(Number(row.latest) * 1000).toISOString(),
  }));
}

/** Stored runs may need the key; `force` deletes it anyway. */
export class AgeKeyNeededError extends Error {
  readonly backups: BackupNeedingKey[];

  constructor(backups: BackupNeedingKey[]) {
    const shown = backups
      .slice(0, 5)
      .map((b) => `${b.name} (${b.runs} ${b.runs === 1 ? 'run' : 'runs'})`)
      .join(', ');
    const more = backups.length > 5 ? ` and ${backups.length - 5} more` : '';
    super(
      `Stored encrypted runs may need this key: ${shown}${more}. ` +
        'Without it they cannot be restored. Delete those runs first, or export the key and delete it with force.'
    );
    this.name = 'AgeKeyNeededError';
    this.backups = backups;
  }
}

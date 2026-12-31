import type { z } from 'zod';

/**
 * One line per backup config field, shown in the OpenAPI spec, the API
 * reference and MCP `get_backup_schema`. Typed against the field map in
 * `schema.ts`, so a new field does not compile until it is described.
 */
export const BACKUP_FIELD_DOCS = {
  name: 'Display name',
  sourceKind: 'Where the data is read from',
  serverId: 'Source server id, when `sourceKind` is `server`',
  sourceS3ProfileId: 'Source S3 profile id, when `sourceKind` is `s3`',
  sourceGitRepoId: 'Git repository id, when `sourceKind` is `git`',
  destinationKind: 'Where the backup is stored; `peer` is Bro Space',
  destinationServerId: 'Destination server id, when `destinationKind` is `server`',
  destinationS3ProfileId: 'Destination S3 profile id, when `destinationKind` is `s3`',
  destinationPeerId: 'Bro Space peer id, when `destinationKind` is `peer`',
  sourceType:
    'What is backed up; `s3` sources only support `path`, `lazybackup_instance` is local only',
  sourcePath:
    'Folder or file, S3 prefix, Docker volume name, database name, or SQLite file, depending on `sourceType`',
  destinationPath:
    'Folder or prefix; must not be used by another backup. Local paths must be under `BACKUP_STORAGE_PATH`',
  schedule:
    '5-field cron in the app timezone; required unless `copyOfConfigId` is set',
  excludePatterns: 'rsync-style patterns, one per line; `path` sources only',
  includePaths:
    'Only these paths under the source folder, one per line (relative, literal names, max 200). Folder `path` backups from this host or a server only; not S3',
  preBackupCommands:
    'Shell commands run on the source first; a failure stops the run. Tokens need `remote_exec`',
  postBackupCommands:
    'Shell commands run after a successful run; a failure is only logged. Tokens need `remote_exec`',
  onFailureCommands:
    'Shell commands run when a run fails or hits its time limit, and on a user cancel when pre-backup commands had started (`LB_STATUS=cancelled`). Tokens need `remote_exec`',
  dbEngine: 'Database engine, when `sourceType` is `database`',
  dbClient:
    'Use the dump tool on the host (`native`) or inside a container (`docker`). The official image has no pg_dump/mysqldump; prefer a server source with `docker`',
  dbContainer:
    'Container name, when `dbClient` is `docker`. In the UI, picking a container replaces connection fields you have not edited',
  dbHost: 'Database host as seen by the dump tool',
  dbPort: 'Database port; empty uses the engine default',
  dbUser: 'Database user',
  dbPassword: 'Database password; never returned. Blank on update keeps the stored one',
  instanceBackupPassphrase:
    'Passphrase for `lazybackup_instance` archives; required unless the destination is local. Never returned',
  enabled: 'Run on schedule',
  enableEncryption: 'Encrypt with the active age key before storing; always on for `peer`',
  enableDedup:
    'Store only new chunks; a folder becomes an archive instead of a browsable copy. Omitted on create picks a default for the source and destination',
  deleteExtraneous:
    'Delete files at the destination that are gone from the source; plain folder backups only. Has no effect with versioning. Older versions, dedup storage and archives in the same folder are kept. On create, true makes an omitted enableVersioning default to false',
  preserveMetadata:
    'Keep hard links, ACLs, xattrs and numeric ids; plain folder backups between local and server only',
  allowEmptySource:
    'Let a run with no source files continue. By default it fails, leaving the destination untouched, when an earlier run had files; folder, Docker volume and database backups, and linked copies',
  stopContainers:
    'Container names stopped while a path or Docker volume backup is copied, then started again (max 200; local/server sources only). Tokens need `remote_exec`',
  stopVolumeContainers:
    'Docker volumes only: stop every running container that uses the volume during the backup, then start those again. Tokens need `remote_exec`',
  bandwidthLimitKbps: 'Transfer cap in KiB/s; null is unlimited',
  runTimeoutMinutes: 'Stop a run after this many minutes; null is no limit',
  restoreTestIntervalDays: 'Days between automatic restore tests; null or 0 is off',
  restoreTestImage:
    'Docker image for database restore tests; null picks one. Tokens need `remote_exec`',
  successPingUrl:
    'Optional extra success ping URL for this backup (same URL and tag rules as the global success ping); sent as well as the global one. Null/empty means none',
  enableVersioning:
    'Keep each run in its own dated folder; cannot be combined with `enableFileRetention`. Omitted on create defaults to true, or false when `enableFileRetention` is true or `deleteExtraneous` is true (the latter has no effect for Bro Space). Explicit values win; update keeps the stored value when omitted',
  versionsToKeep:
    'Versions to keep in `count` mode; omitted on create defaults to 7 (update keeps the stored value)',
  versionRetentionMode:
    '`count` keeps the newest N; `gfs` keeps the newest per day, week and month',
  gfsKeepDaily: 'Daily versions to keep in `gfs` mode',
  gfsKeepWeekly: 'Weekly versions to keep in `gfs` mode',
  gfsKeepMonthly: 'Monthly versions to keep in `gfs` mode',
  enableFileRetention:
    'Delete files older than `retentionMaxAge`; a folder backup keeps files the source still has. On create, true makes an omitted `enableVersioning` default to false',
  retentionMaxAge: 'Maximum file age, in `retentionMaxAgeUnit`',
  retentionMaxAgeUnit: 'Unit of `retentionMaxAge`',
  retentionMinKeep: 'Newest files always kept, whatever their age',
  copyOfConfigId:
    'Create a linked copy of this backup: it stores the parent’s output in a second place after each run. Source and schedule are ignored; cannot be changed later',
} as const;

/** Attach descriptions without changing what the schemas accept. */
export function describeFields<
  T extends Record<string, z.ZodType> & Record<keyof T, z.ZodType>,
>(fields: T & Record<Exclude<keyof T, keyof typeof BACKUP_FIELD_DOCS>, never>): T {
  return Object.fromEntries(
    Object.entries(fields as Record<string, z.ZodType>).map(([key, schema]) => [
      key,
      schema.describe(BACKUP_FIELD_DOCS[key as keyof typeof BACKUP_FIELD_DOCS]),
    ])
  ) as T;
}

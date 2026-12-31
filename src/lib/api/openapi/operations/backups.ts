import { z } from 'zod'
import type { ApiOperation } from '../types'
import {
  backupConfigSchema,
  backupConfigUpdateSchema,
  databaseConnectionTestSchema,
} from '@/lib/backup/schema'
import { databaseListProbeSchema } from '@/lib/backup/database-probe-schema'
import { bulkCreateBackupsSchema } from '@/lib/backup/bulk'
import {
  repairBodySchema,
  restoreRequestSchema,
  restoreTestBodySchema,
  startBackupSchema,
  verifyBodySchema,
} from '@/lib/backup/request-schemas'
import { storedRunsImportSchema } from '@/lib/backup/stored-runs/types'

const retentionPreviewQuery = {
  enableVersioning: {
    description: 'Overlay unsaved retention policy: enable version retention (true/false)',
    schema: z.boolean(),
  },
  versionsToKeep: {
    description: 'Newest versions to keep with `versionRetentionMode=count`',
    schema: z.number().int().min(1).max(100),
  },
  versionRetentionMode: {
    description: '`count` keeps the newest N; `gfs` keeps newest per day/week/month',
    schema: z.enum(['count', 'gfs']),
  },
  gfsKeepDaily: { description: 'GFS daily versions to keep (0–1000)', schema: z.number().int().min(0).max(1000) },
  gfsKeepWeekly: { description: 'GFS weekly versions to keep (0–1000)', schema: z.number().int().min(0).max(1000) },
  gfsKeepMonthly: { description: 'GFS monthly versions to keep (0–1000)', schema: z.number().int().min(0).max(1000) },
  enableFileRetention: {
    description: 'Overlay unsaved retention policy: enable age-based file retention (true/false)',
    schema: z.boolean(),
  },
  retentionMaxAge: { description: 'Max age before deletion (1–3650)', schema: z.number().min(1).max(3650) },
  retentionMaxAgeUnit: { description: 'Age unit', schema: z.enum(['days', 'months']) },
  retentionMinKeep: { description: 'Always keep the newest N files', schema: z.number().min(1).max(10000) },
} satisfies NonNullable<ApiOperation['query']>

const historyListQuery = {
  limit: {
    description: 'Page size; values are clamped to 1–500 (default 500)',
    schema: z.number().int().min(1).max(500),
  },
  offset: { description: 'Rows to skip (default 0)', schema: z.number().int().min(0) },
  status: {
    description: '`running`, `success`, `failed`, or `waiting` (Bro Space staged, not yet ACKed)',
    schema: z.enum(['running', 'success', 'failed', 'waiting']),
  },
  configId: {
    description: 'Backup config id (`backupId` is accepted as a legacy alias)',
    schema: z.string(),
  },
  search: {
    description: 'Case-insensitive match on backup name, server name, source or destination path',
    schema: z.string(),
  },
  day: { description: 'Single calendar day in the app timezone (`YYYY-MM-DD`)', schema: z.string() },
  from: { description: 'Inclusive start day key (`YYYY-MM-DD`, app timezone)', schema: z.string() },
  to: { description: 'Inclusive end day key (`YYYY-MM-DD`, app timezone)', schema: z.string() },
} satisfies NonNullable<ApiOperation['query']>

const historyListQuerySchemaNote = 'Query parameters are parsed by hand; the schemas document their types and bounds.'

export const backupOperations: ApiOperation[] = [
  // --- Backups ---------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/backups',
    tag: 'Backups',
    summary: 'List backup configurations',
    description:
      'All From→To configs with endpoints, latest run, next scheduled run, overdue flag, validation result and linked copy summaries. Secrets are redacted. `overdue` is true when no run succeeded since the schedule expected one (2 h grace), or when the current run has been going for longer than the schedule interval plus 2 h and at least 24 h. A `running` `latestRun` also has `live`: the run is executing in this process now. `recentRuns` holds the last 30 runs, newest first, as `{ id, outcome, startTime }`; `outcome` is `success`, `warning` (stored, but the log holds something to look at), `failed`, `damaged` (a check found damaged stored data), `recovered` (failed, then a retry worked), `cancelled`, `running` or `waiting` (not yet received by the Bro Space friend).',
    access: 'read',
    responses: {
      200: {
        description:
          'Array of backup configs plus `scheduleLabel`, `timezone`, `nextRun`, `nextRunFormatted`, `latestRun`, `recentRuns`, `overdue`, `parentName`, `copies`, `lastValidation`',
        example: [
          {
            id: 'cfg_1',
            name: 'NAS app data',
            sourceKind: 'server',
            serverId: 'srv_1',
            sourceType: 'path',
            sourcePath: '/srv/app/data',
            destinationKind: 'local',
            destinationPath: '/backups/nas/app-data',
            schedule: '0 2 * * *',
            enabled: true,
            enableEncryption: false,
            enableDedup: false,
            hasDbPassword: false,
            hasInstanceBackupPassphrase: false,
            scheduleLabel: 'every day at 02:00',
            nextRun: '2026-01-02T02:00:00.000Z',
            latestRun: {
              id: 'hist_1',
              status: 'success',
              startTime: '2026-01-01T02:00:00.000Z',
              endTime: '2026-01-01T02:00:12.000Z',
            },
            recentRuns: [
              { id: 'hist_1', outcome: 'success', startTime: '2026-01-01T02:00:00.000Z' },
            ],
            overdue: false,
            copies: [],
          },
        ],
      },
    },
    mcp: { tool: 'list_backups' },
  },
  {
    method: 'POST',
    path: '/api/backups',
    tag: 'Backups',
    summary: 'Create a backup configuration',
    description:
      'From→To config: `sourceKind`/`destinationKind` are `local|server|s3|git` / `local|server|s3|peer`; `sourceType` is `path|docker_volume|database|lazybackup_instance|git_repo`. A linked copy passes `copyOfConfigId` and only destination/retention fields. `stopContainers` / `stopVolumeContainers` stop Docker containers while a local/server path or volume is copied and start them again afterwards. Token callers need `remote_exec` for lifecycle commands, container stops, a local source outside `BACKUP_STORAGE_PATH`, or a non-empty `restoreTestImage`.',
    access: 'write',
    body: backupConfigSchema,
    example: {
      name: 'NAS app data',
      sourceKind: 'server',
      serverId: 'srv_1',
      sourceType: 'path',
      sourcePath: '/srv/app/data',
      destinationKind: 'local',
      destinationPath: '/backups/nas/app-data',
      schedule: '0 2 * * *',
    },
    responses: {
      201: {
        description: 'Created config (redacted) with endpoints and `lastValidation: null`',
      },
      400: { description: 'Validation error, dangling references, missing transfer key or invalid local destination' },
      409: { description: 'Destination already used by another backup (`conflictingBackup`)' },
      500: { description: 'Failed to create backup configuration' },
    },
    mcp: { tool: 'create_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/bulk',
    tag: 'Backups',
    summary: 'Create several backups from one template (volumes or databases)',
    description:
      'Creates one ordinary backup config per selected Docker volume (`sourceType=docker_volume`) or database (`sourceType=database`, PostgreSQL/MySQL/MariaDB, not SQLite). 1–100 items. Each item runs the same validation, permission, transfer-key and destination-guard checks as POST /api/backups; all items are validated first and inserted in one transaction, or none. Names are `<template name> - <item>` (just the item when the template name is empty/default); destinations are `<template destination>/<safe slug of item>` with colliding slugs suffixed `-2`, `-3`, …; S3/peer/server destinations get normalized segments. Errors name the failing item. Each created backup is scheduled like a single create. Linked copies are refused.',
    access: 'write',
    body: bulkCreateBackupsSchema,
    example: {
      template: {
        name: 'Volumes',
        sourceKind: 'server',
        serverId: 'srv_1',
        sourceType: 'docker_volume',
        sourcePath: 'ignored-placeholder',
        destinationKind: 'local',
        destinationPath: '/backups/nas/volumes',
        schedule: '0 2 * * *',
      },
      items: [{ volumeName: 'app_data' }, { volumeName: 'uploads' }],
    },
    responses: {
      201: {
        description: '`{ created: [...], count }` — the created configs (redacted) with endpoints and `lastValidation: null`',
      },
      400: { description: 'Validation error (details name the item), dangling references, missing transfer key or invalid local destination' },
      403: { description: 'Token lacks remote_exec for a lifecycle command, local source outside BACKUP_STORAGE_PATH or restore test image' },
      409: { description: 'Destination already used by another backup (`conflictingBackup`)' },
      500: { description: 'Failed to create backup configurations' },
    },
    mcp: { tool: 'create_backups' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}',
    tag: 'Backups',
    summary: 'Get a backup configuration',
    description:
      'Full config with endpoints (secrets redacted), upcoming schedule, latest run, parent/copies summaries and last validation result.',
    access: 'read',
    params: { id: 'Backup config id' },
    responses: {
      200: {
        description:
          'Config row plus `scheduleLabel`, `timezone`, `nextRun`, `nextRunFormatted`, `latestRun`, `parent`, `copies`, `lastValidation: { ok, at, checks }`',
        example: {
          id: 'cfg_1',
          name: 'NAS app data',
          sourceKind: 'server',
          serverId: 'srv_1',
          sourceType: 'path',
          sourcePath: '/srv/app/data',
          destinationKind: 'local',
          destinationPath: '/backups/nas/app-data',
          schedule: '0 2 * * *',
          enabled: true,
          enableEncryption: false,
          enableDedup: false,
          scheduleLabel: 'every day at 02:00',
          nextRun: '2026-01-02T02:00:00.000Z',
          latestRun: null,
          parent: null,
          copies: [],
          lastValidation: { ok: true, at: '2026-01-01T01:00:00.000Z', checks: [] },
        },
      },
      404: { description: 'Backup configuration not found' },
    },
    mcp: { tool: 'get_backup' },
  },
  {
    method: 'PUT',
    path: '/api/backups/{id}',
    tag: 'Backups',
    summary: 'Update a backup configuration (partial merge)',
    description:
      'Partial merge: omitted keys keep the stored value, `null` clears, a value sets. `copyOfConfigId` is immutable. Same validation, key, `remote_exec` and destination-conflict rules as create; reschedules when enabled.',
    access: 'write',
    params: { id: 'Backup config id' },
    body: backupConfigUpdateSchema,
    example: { name: 'NAS app data (nightly)', schedule: '30 3 * * *' },
    responses: {
      200: { description: 'Updated config (redacted) with endpoints and `lastValidation`' },
      400: { description: 'Validation error, dangling references, missing transfer key or immutable copy parent' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'Destination already used by another backup (`conflictingBackup`)' },
      500: { description: 'Failed to update backup configuration' },
    },
    mcp: { tool: 'update_backup' },
  },
  {
    method: 'DELETE',
    path: '/api/backups/{id}',
    tag: 'Backups',
    summary: 'Delete a backup configuration',
    description:
      'Stops schedules, deletes linked copies, queues Bro Space deletes, removes dedup catalogs/index caches and archive indexes, and cascades history. Answers `{ success: true }` even when the id does not exist.',
    access: 'write',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: '`{ success: true }`' },
      500: { description: 'Failed to delete backup configuration' },
    },
    mcp: { tool: 'delete_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/run',
    tag: 'Backups',
    summary: 'Run a backup now',
    description:
      'Starts a normal run or a linked copy immediately, bypassing the schedule queue but honoring start locks (409 while the backup, a linked copy or a restore is active).',
    access: 'write',
    params: { id: 'Backup config id' },
    responses: {
      200: {
        description: '`{ success: true, message: "Backup started successfully", historyId }`',
        example: { success: true, message: 'Backup started successfully', historyId: 'hist_1' },
      },
      400: { description: 'Linked copy cannot start (e.g. parent has no successful run)' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'Already running, restore active or linked copy running (`historyId` included)' },
      500: { description: 'Failed to run backup' },
    },
    mcp: { tool: 'run_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/toggle',
    tag: 'Backups',
    summary: 'Enable or disable a backup',
    description: 'Flips `enabled` and schedules or stops its cron job. Bodyless.',
    access: 'write',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: 'Updated redacted config with endpoints' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to toggle backup status' },
    },
    mcp: { tool: 'toggle_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/validate',
    tag: 'Backups',
    summary: 'Validate a backup without transferring',
    description:
      'Probes source/destination endpoints and stores the last validation result on the config. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: '`{ ok, checks, at }` (also persisted as `lastValidation`)' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to validate backup' },
    },
    mcp: { tool: 'validate_backup' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}/retention-preview',
    tag: 'Backups',
    summary: 'Preview retention keep/delete split',
    description:
      'Read-only: lists the destination with the retention listing code and reports what would be kept or deleted plus the rule for each item. Query parameters overlay unsaved policy values (validated with the same rules as save). Deletes nothing. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Backup config id' },
    query: retentionPreviewQuery,
    responses: {
      200: {
        description:
          '`{ supported, destinationKind, mode, timeZone, items: [{ name, date, keep, reasons }], keepCount, deleteCount, truncated, warnings, policy }` (or `{ supported: false, reason }`)',
      },
      400: { description: 'Invalid retention policy override (`details` list)' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to preview retention' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'preview_retention' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}/stored-runs',
    tag: 'Backups',
    summary: 'Find backups in storage without a history row',
    description:
      'Read-only: scan only this backup\'s destination (local, SSH key or S3; not Bro Space or linked copies) and list backups that have no history row yet: archives with a final name, valid dedup manifests, S3 trees with `.lazybackup-tree-v1`, and plain local/SSH tree versions (marked as possibly incomplete). Foreign entries of other configs and names already used by history are skipped. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Backup config id' },
    responses: {
      200: {
        description:
          '`{ items: [{ id, kind, name, versionName, artifactPath, createdAt, fromVersionName, complete, encrypted, fileCount, totalSize }], warnings }`, newest first',
      },
      400: { description: 'Unsupported config (peer destination, linked copy, password-only server)' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to scan stored backups' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'scan_stored_runs' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/stored-runs/import',
    tag: 'Backups',
    summary: 'Import backups found in storage',
    description:
      'Import the selected backups found by `GET /api/backups/{id}/stored-runs` as successful history rows. Each row gets the current config snapshot with the stored file\'s own encryption and dedup format and a log line `Imported from storage on <date>`. Requires `confirm: true`; refuses while a backup, restore or repair of this config is active (409). Repeating it is safe: imported names are skipped.',
    access: 'write',
    params: { id: 'Backup config id' },
    body: storedRunsImportSchema,
    example: { confirm: true, ids: ['<candidate id>'] },
    responses: {
      200: {
        description: '`{ imported: [{ id, historyId, artifactPath, createdAt }], skipped: [{ id, reason }] }`',
      },
      400: { description: 'Validation error or unsupported config' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'A backup, restore or repair of this config is active' },
      500: { description: 'Failed to import stored backups' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'import_stored_runs' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}/storage',
    tag: 'Backups',
    summary: 'Backup destination storage summary',
    description:
      'Cached per-backup summary of files stored at the destination (5 min stale-while-revalidate). `refresh=1` re-measures once the cache is at least 60 s old.',
    access: 'read',
    params: { id: 'Backup config id' },
    query: {
      refresh: { description: 'Set to `1` to force a re-measure when the cache is ≥60 s old', schema: z.enum(['1']) },
    },
    responses: {
      200: { description: 'Destination summary (kind, path, files/bytes, unique vs logical bytes, warnings)' },
      404: { description: 'Backup configuration not found' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'get_backup_storage' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}/recovery-sheet',
    tag: 'Backups',
    summary: 'Recovery sheet for an instance backup',
    description:
      'Browser session only. Plain-text download (`text/plain`, attachment) listing where the instance archive is stored, what is needed to recover (archive passphrase, storage keys, old app password), non-default environment settings and the recovery steps. Contains no secrets. Only for `lazybackup_instance` backups.',
    access: 'session',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: 'Recovery sheet text as an attachment', contentType: 'text/plain' },
      400: { description: 'Backup is not a LazyBackup instance backup' },
      401: { description: 'Session required' },
      404: { description: 'Backup configuration not found' },
    },
    mcp: { none: 'Plain-text operator checklist for the browser download button; use the backup config and docs instead.' },
  },
  {
    method: 'GET',
    path: '/api/backups/storage-root',
    tag: 'Backups',
    summary: 'Local storage root, allowed local paths and container info',
    description:
      'Effective `BACKUP_STORAGE_PATH` root, allowed local roots and `inContainer` (Docker/Podman marker files) for local-path hints. With `path`, also reports `pathOnMountedVolume`: whether the target (or its nearest existing parent) has a different `st_dev` from `/` inside a container; null when not in a container or unknown.',
    access: 'read',
    query: {
      path: {
        description: 'Optional local path to check for a mounted volume inside a container',
        schema: z.string(),
      },
    },
    responses: {
      200: {
        description:
          '`{ storageRoot, allowedRoots, allowArbitraryLocalPaths, inContainer, pathOnMountedVolume? }`',
      },
    },
    mcp: { tool: 'get_storage' },
  },
  {
    method: 'POST',
    path: '/api/backups/start',
    tag: 'Backups',
    summary: 'Start a backup by configId (legacy)',
    description:
      'Starts a run by config id in the body and answers 201. Prefer `POST /api/backups/{id}/run`. Malformed JSON is 400; a missing/unknown `configId` is 404.',
    access: 'write',
    body: startBackupSchema,
    example: { configId: 'cfg_1' },
    responses: {
      201: { description: '`{ message: "Backup started successfully", historyId }`' },
      400: { description: 'Invalid JSON body or linked copy cannot start' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'Already running / restore active (`historyId` included)' },
      500: { description: 'Failed to start backup' },
    },
    mcp: { tool: 'run_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/database/test',
    tag: 'Backups',
    summary: 'Test a database connection without saving',
    description:
      'Ad-hoc database probe via native client or `docker exec`. `useStoredPassword: true` reuses the password stored on `backupId` only against the same saved target. `connectionOnly: true` tests connectivity/credentials without selecting the target database (Postgres uses `postgres`/`template1`, MySQL/MariaDB select none), so a database that does not exist yet still passes. Denied for `read_only` tokens.',
    access: 'write',
    body: databaseConnectionTestSchema,
    example: {
      sourceKind: 'server',
      serverId: 'srv_1',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'postgres',
      dbHost: '127.0.0.1',
      dbPort: 5432,
      dbUser: 'app',
      dbPassword: 'secret',
      sourcePath: 'appdb',
    },
    responses: {
      200: { description: '`{ success: true, result }` (stdout of the probe)' },
      400: { description: 'Validation error, stored-password mismatch or connection failed' },
      404: { description: 'Server or backup (for stored password) not found' },
      500: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'test_database' },
  },
  {
    method: 'POST',
    path: '/api/backups/database/list',
    tag: 'Backups',
    summary: 'List databases on a server without saving',
    description:
      'Ad-hoc database list via the native client or `docker exec`, with the same connection fields and validation rules as `POST /api/backups/database/test` (no database name needed; PostgreSQL connects to `postgres`, MySQL/MariaDB run `SHOW DATABASES`). Hides `template0`, `template1`, `information_schema`, `performance_schema`, `mysql` and `sys`; keeps `postgres` (usually empty). SQLite is rejected. Denied for `read_only` tokens. `useStoredPassword` / `backupId` work like the test route.',
    access: 'write',
    body: databaseListProbeSchema,
    example: {
      sourceKind: 'server',
      serverId: 'srv_1',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'postgres',
      dbHost: '127.0.0.1',
      dbPort: 5432,
      dbUser: 'app',
      dbPassword: 'secret',
    },
    responses: {
      200: { description: '`{ databases: string[] }` (sorted, hidden system databases removed)' },
      400: { description: 'Validation error, stored-password mismatch or list failed' },
      404: { description: 'Server or backup (for stored password) not found' },
      500: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'list_databases' },
  },

  // --- Verification / restore tests ------------------------------------------
  {
    method: 'GET',
    path: '/api/backups/{id}/verify',
    tag: 'Verification',
    summary: 'Verify summary for a backup',
    description:
      'Newest 20 verification/repair runs (without logs or heavy damage lists), the active check snapshot and last successful quick/deep timestamps. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: '`{ runs, running, lastOk, lastDeepOk }`' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to load verification runs' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'list_verifications' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/verify',
    tag: 'Verification',
    summary: 'Start a deduplicated storage verification',
    description:
      'Starts an async quick (metadata) or deep (`readData: true`) check of the backup\'s deduplicated chunk store. Returns 202 `{ verifyId, status: "running" }` or the finished row with `wait: true`. Quick checks are allowed for `read_only` tokens; deep checks return 403 for them. Conflicts (409) while a backup or another check/repair runs for the config.',
    access: 'read',
    params: { id: 'Backup config id' },
    body: verifyBodySchema,
    bodyRequired: false,
    example: { readData: false, wait: false },
    responses: {
      200: { description: 'Finished verify run row (`wait: true`)' },
      202: { description: '`{ verifyId, status: "running" }`' },
      400: { description: 'Validation error or destination does not support verification' },
      403: { description: '`readData: true` requested with a `read_only` token' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'Backup, verify/repair/restore-test job already active (`verifyId?`)' },
      500: { description: 'Failed to start verification' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'verify_backup' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/repair',
    tag: 'Verification',
    summary: 'Repair deduplicated storage damage',
    description:
      'Repairs damage found by the latest finished verification (re-reads candidate packs, salvages healthy chunks into new packs, retires damaged indexes) and runs a follow-up quick verify. Requires `confirm: true`; write tool (403 for `read_only`), logged to the audit log.',
    access: 'write',
    params: { id: 'Backup config id' },
    body: repairBodySchema,
    bodyRequired: false,
    example: { confirm: true },
    responses: {
      202: { description: '`{ verifyId }` for the repair job; poll `GET /api/verifications/{id}`' },
      400: { description: 'Missing `confirm: true` or validation error' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'No repairable damage or a conflicting backup/restore/check is active' },
      500: { description: 'Failed to start storage repair' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'repair_backup' },
  },
  {
    method: 'GET',
    path: '/api/backups/{id}/restore-test',
    tag: 'Verification',
    summary: 'Restore test summary for a backup',
    description:
      'Newest 20 restore-test runs (without logs), the active one and last success/finished timestamps. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Backup config id' },
    responses: {
      200: { description: '`{ runs, running, lastSuccess, lastFinished }`' },
      401: { description: 'Unauthorized' },
      404: { description: 'Backup configuration not found' },
      500: { description: 'Failed to load restore test runs' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'list_restore_tests' },
  },
  {
    method: 'POST',
    path: '/api/backups/{id}/restore-test',
    tag: 'Verification',
    summary: 'Run a restore test',
    description:
      'Restores the latest successful live run (or `historyId`) into a disposable target and proves it loads. Returns 202 `{ verifyId, status: "running" }` or the finished row with `wait: true`. Write tool (403 for `read_only`); `lazybackup_instance` and peer destinations are unsupported (400).',
    access: 'write',
    params: { id: 'Backup config id' },
    body: restoreTestBodySchema,
    bodyRequired: false,
    example: { wait: false },
    responses: {
      200: { description: 'Finished restore-test run row (`wait: true`)' },
      202: { description: '`{ verifyId, status: "running" }`' },
      400: { description: 'Validation error, unsupported config or no successful run to test' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'Backup configuration not found' },
      409: { description: 'Another check/repair/restore-test of the config or a repair is active (`verifyId?`)' },
      500: { description: 'Failed to start restore test' },
      503: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'test_restore' },
  },
  {
    method: 'GET',
    path: '/api/verifications/{id}',
    tag: 'Verification',
    summary: 'Get a verification run',
    description:
      'One verify/repair/restore-test row including its capped `logOutput` and parsed `result`. While running it returns the live log (`liveLog: true`, `livePhase`) and `progress`.',
    access: 'read',
    params: { id: 'Verification run id (verifyId)' },
    responses: {
      200: {
        description:
          '`{ id, configId, kind, readData, startTime, endTime, status, result, errorMessage, logOutput, triggeredBy, progress, liveLog?, livePhase? }`',
      },
      404: { description: 'Verification run not found' },
    },
    mcp: { tool: 'get_verification' },
  },
  {
    method: 'POST',
    path: '/api/verifications/{id}/cancel',
    tag: 'Verification',
    summary: 'Cancel a verification run',
    description: 'Stops a running/waiting check in this process (waiting mailbox checks are cancelled atomically). Bodyless.',
    access: 'write',
    params: { id: 'Verification run id (verifyId)' },
    responses: {
      200: { description: '`{ cancelled: true }`' },
      404: { description: 'Not found or not active in this process' },
      409: { description: 'Verification already finished' },
      500: { description: 'Failed to cancel verification run' },
    },
    mcp: { tool: 'cancel_verification' },
  },

  // --- History ---------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/history',
    tag: 'History',
    summary: 'List backup history',
    description:
      'Newest runs first without `logOutput`, with delivery state, retry lifecycle, artifact damage and `hasWarnings` (a successful run whose log holds a warning). `running` rows have `live`: the run is executing in this process now. ' +
      historyListQuerySchemaNote,
    access: 'read',
    query: historyListQuery,
    responses: {
      200: {
        description:
          '`{ history, pagination: { total, limit, offset, hasMore }, filters: { status, configId, configName, search, day, from, to } }`',
        example: {
          history: [
            {
              id: 'hist_1',
              configId: 'cfg_1',
              status: 'success',
              startTime: '2026-01-01T02:00:00.000Z',
              endTime: '2026-01-01T02:00:12.000Z',
              fileCount: 120,
              totalSize: 52428800,
              transferredSize: 1048576,
              artifactPath: '/backups/nas/app-data',
              retryState: null,
              retryAt: null,
              recoveredByHistoryId: null,
            },
          ],
          pagination: { total: 1, limit: 500, offset: 0, hasMore: false },
          filters: { status: null, configId: null, configName: null, search: null, day: null, from: null, to: null },
        },
      },
    },
    mcp: { tool: 'list_history' },
  },
  {
    method: 'GET',
    path: '/api/history/{id}',
    tag: 'History',
    summary: 'Get a history entry',
    description:
      'Full run row including `logOutput`, `artifactDamage`, delivery state/error/progress, retry fields and `restoreDefaults`. While `running`, the live log/phase is served with `liveLog: true` when available.',
    access: 'read',
    params: { id: 'History entry id' },
    responses: {
      200: {
        description:
          'Run row with `logOutput`, `configSnapshot`, `artifactPath`, `artifactSha256`, `deliveryState`, `deliveryError`, `deliveryProgress`, `artifactDamage`, `sourceHasFiles` (whether the source had files/tables to back up; null when unknown or not a path/volume/database run), `hasWarnings` (a successful run whose log holds a warning; null on failed or running rows), retry fields and `backupConfig`',
        example: {
          id: 'hist_1',
          configId: 'cfg_1',
          status: 'success',
          startTime: '2026-01-01T02:00:00.000Z',
          endTime: '2026-01-01T02:00:12.000Z',
          artifactPath: '/backups/nas/app-data/2026-01-01_02-00-00',
          logOutput: 'Path backup completed successfully',
          artifactDamage: null,
          sourceHasFiles: true,
          hasWarnings: false,
          deliveryState: 'local',
          deliveryError: null,
          deliveryProgress: null,
          retryState: null,
          retryAt: null,
          recoveredByHistoryId: null,
          restoreDefaults: { targetPath: '/srv/app/data' },
        },
      },
      404: { description: 'Backup history entry not found' },
    },
    mcp: { tool: 'get_history' },
  },
  {
    method: 'DELETE',
    path: '/api/history/{id}',
    tag: 'History',
    summary: 'Delete a history entry',
    description:
      'Deletes the row, queues Bro Space deletes for its artifacts and removes its archive index cache. Does not delete the artifact from local/SSH/S3 destinations.',
    access: 'write',
    params: { id: 'History entry id' },
    responses: {
      200: { description: '`{ message: "Backup history entry deleted successfully" }`' },
      404: { description: 'Backup history entry not found' },
      500: { description: 'Failed to delete backup history entry' },
    },
    mcp: { tool: 'delete_history' },
  },
  {
    method: 'POST',
    path: '/api/history/{id}/cancel',
    tag: 'History',
    summary: 'Cancel a running backup',
    description:
      'Aborts a backup active in this process. The run ends failed with `Cancelled by user`, fires no failure webhook, and a cancelled linked copy is not started. On-failure commands run with `LB_STATUS=cancelled` when the run had already started its pre-backup commands. Bodyless.',
    access: 'write',
    params: { id: 'History entry id' },
    responses: {
      200: { description: '`{ success: true, message: "Cancellation requested", historyId }`' },
      404: { description: 'History entry not found or run is not active in this process' },
      409: { description: 'Run already finished' },
      500: { description: 'Failed to cancel backup run' },
    },
    mcp: { tool: 'cancel_run' },
  },
  {
    method: 'GET',
    path: '/api/history/{id}/download',
    tag: 'History',
    summary: 'Download a backup artifact',
    description:
      'Streams the artifact as an attachment (plaintext; dedup manifests are materialized, encrypted archives stay encrypted as `.age`). Download is a GET but contents are data: `read_only` tokens get 403. `retry=1` forgets a failed Bro recall first.',
    access: 'write',
    params: { id: 'History entry id' },
    query: {
      retry: { description: 'Set to `1` to retry a failed Bro Space recall before downloading', schema: z.enum(['1']) },
      acceptChanged: {
        description:
          'Set to `1` to download a complete file that differs from the run’s record (see the 409)',
        schema: z.enum(['1']),
      },
    },
    responses: {
      200: {
        description: 'Artifact bytes with `Content-Type: application/octet-stream`, `Content-Disposition` and `Content-Length` when known',
        contentType: 'application/octet-stream',
      },
      202: { description: 'Bro Space recall pending: `{ status: "waiting", recallId, message }`' },
      400: { description: 'Artifact removed, damaged or cannot be downloaded / recall blocked' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'History entry or backup configuration not found' },
      409: { description: 'The file is complete but is not the one this run recorded; repeat with `acceptChanged=1`' },
    },
    mcp: { none: 'MCP tools return JSON and do not stream backup artifacts; use GET with a non-read_only token.' },
  },
  {
    method: 'GET',
    path: '/api/history/{id}/files',
    tag: 'History',
    summary: 'Browse or search files inside a backup run',
    description:
      'Lists a directory (`path`) or searches (`search`) inside a successful path or Docker volume run. Returns 202 while an archive index is built in the background or a Bro recall is pending. Files are data: `read_only` tokens get 403.',
    access: 'write',
    params: { id: 'History entry id' },
    query: {
      path: { description: 'Directory relative to the backup root (omit for root)', schema: z.string() },
      search: { description: 'Case-insensitive substring search', schema: z.string() },
      cursor: { description: 'Opaque `nextCursor` from the previous page', schema: z.string() },
      limit: { description: 'Page size (1–500)', schema: z.number().int().min(1).max(500) },
    },
    responses: {
      200: {
        description:
          '`{ status: "ready", entries: [{ name, path, type, size, mtime, mode, linkTarget? }], nextCursor, truncated? }`',
      },
      202: { description: '`{ status: "indexing", progress? }` or `{ status: "waiting", recallId, message }`' },
      400: { description: 'Unsupported run type or invalid path' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'History entry not found' },
    },
    mcp: { tool: 'list_backup_files' },
  },
  {
    method: 'GET',
    path: '/api/history/{id}/files/download',
    tag: 'History',
    summary: 'Download individual files from a backup run',
    description:
      'Streams one file or a folder/selection as `tar.gz` (always plaintext). Repeat `path` for multiple entries. `check=1` validates the selection and answers JSON `{ status: "ready", filename, contentType, contentLength }` instead of content. Files are data: `read_only` tokens get 403.',
    access: 'write',
    params: { id: 'History entry id' },
    query: {
      path: {
        description: 'Relative path to download; repeat for multiple paths',
        schema: z.array(z.string()).min(1),
        required: true,
      },
      check: { description: 'Set to `1` to validate the selection without returning content', schema: z.enum(['1']) },
    },
    responses: {
      200: {
        description: 'File bytes or `tar.gz` stream (or the JSON check result when `check=1`)',
        contentType: 'application/octet-stream',
      },
      202: { description: '`{ status: "indexing" }` or `{ status: "waiting", recallId, message }`' },
      400: { description: 'No path given, unsupported run or blocked selection' },
      403: { description: 'Token is `read_only`' },
      404: { description: 'History entry not found' },
    },
    mcp: { none: 'MCP tools return JSON and do not stream file contents; use GET with a non-read_only token.' },
  },
  {
    method: 'POST',
    path: '/api/history/{id}/restore',
    tag: 'Restore',
    summary: 'Restore a backup run',
    description:
      'Restores a path, Docker volume, database or Git run. Requires `confirm: true`. By default starts an async job and returns 202 `{ restoreId, status: "running" }`; pass `?wait=1` or `wait: true` to wait for the result. Changing the target path/database/volume/host requires `allowRetarget: true` and a `remote_exec` token. Database restores (Postgres/MySQL/MariaDB) accept `databaseTarget` `{ client?, container?, host?, port?, user?, password? }` for another target server or credentials (omitted fields use the run’s settings; leave `password` out to use the saved one; changing host/client/container/user is a retarget) and `createDatabase: true` to create the target database if missing after the whole dump passed verification (never dropped on failure; roles/grants are not in the dump). `includePaths` enables selective restore for path/volume runs. `retry: true` forgets a failed Bro recall first. `acceptChangedArtifact: true` uses a complete file that differs from the run’s record, which is normal after recovering an instance from an older copy of its data: when it was made and with which settings is unknown, and a file that fails its own checks is refused anyway.',
    access: 'write',
    params: { id: 'History entry id' },
    query: {
      wait: { description: 'Set to `1` (or send `wait: true`) to wait for completion', schema: z.enum(['1']) },
    },
    body: restoreRequestSchema,
    bodyRequired: false,
    example: { confirm: true },
    responses: {
      200: {
        description:
          'Completed restore (wait mode): `{ success: true, targetPath? | database? | volumeName?, restoreId?, log }`',
      },
      202: { description: '`{ restoreId, status: "running" }` or pending Bro recall `{ status: "waiting", recallId, message }`' },
      400: { description: 'Confirm missing, validation error, unsupported source type or peer recall blocked/failed' },
      403: { description: 'Retarget needs `remote_exec` or token is `read_only`' },
      404: { description: 'Backup history entry not found' },
      409: { description: 'A restore for this run/config is already active, a backup is running, or (wait mode) the stored file is not the one this run recorded' },
      502: { description: 'Retarget server unreachable' },
    },
    mcp: { tool: 'restore_history' },
  },
  {
    method: 'GET',
    path: '/api/history/stats',
    tag: 'History',
    summary: 'Backup history statistics',
    description: 'Totals, status counts, success rate (finished runs), average size and optionally the last 10 runs for a chart.',
    access: 'read',
    query: {
      chartData: { description: 'Set to `true` to include `chartHistory`', schema: z.string() },
    },
    responses: {
      200: {
        description:
          '`{ totalBackups, statusCounts, successRate, avgSize, recentBackup, chartHistory }`',
      },
    },
    mcp: { tool: 'get_history_stats' },
  },

  // --- Restores --------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/restores',
    tag: 'Restore',
    summary: 'List restore attempts',
    description: 'Newest first, without `logOutput`. Optional `configId` / `historyId` filters and `limit` (1–200, default 50).',
    access: 'read',
    query: {
      configId: { description: 'Backup config id', schema: z.string() },
      historyId: { description: 'History entry id', schema: z.string() },
      limit: { description: 'Page size (1–200, default 50)', schema: z.number().int().min(1).max(200) },
    },
    responses: {
      200: {
        description:
          '`{ restores: [{ id, historyId, configId, sourceType, target, startTime, endTime, status, errorMessage, triggeredBy }], limit }`',
      },
      401: { description: 'Unauthorized' },
    },
    mcp: { tool: 'list_restores' },
  },
  {
    method: 'GET',
    path: '/api/restores/{id}',
    tag: 'Restore',
    summary: 'Get a restore attempt',
    description:
      'One restore row including its capped `logOutput`; while running returns the live log (`liveLog: true`, `livePhase`). A pending Bro recall returns `{ status: "waiting", recallId, message }`.',
    access: 'read',
    params: { id: 'Restore run id (restoreId)' },
    responses: {
      200: {
        description:
          '`{ id, historyId, configId, sourceType, target, startTime, endTime, status, errorMessage, logOutput, triggeredBy, liveLog?, livePhase? }`',
      },
      401: { description: 'Unauthorized' },
      404: { description: 'Restore run not found' },
    },
    mcp: { tool: 'get_restore' },
  },
  {
    method: 'POST',
    path: '/api/restores/{id}/cancel',
    tag: 'Restore',
    summary: 'Cancel a running restore',
    description:
      'Aborts a restore active in this process. The row ends failed with `Cancelled by user` and its log warns that the target may be partially modified. Bodyless.',
    access: 'write',
    params: { id: 'Restore run id (restoreId)' },
    responses: {
      200: { description: '`{ cancelled: true }`' },
      404: { description: 'Restore not found or not active in this process' },
      409: { description: 'Restore already finished' },
      500: { description: 'Failed to cancel restore run' },
    },
    mcp: { tool: 'cancel_restore' },
  },
]

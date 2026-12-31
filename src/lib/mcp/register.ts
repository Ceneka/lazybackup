import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AuditActor } from '@/lib/auth/audit'
import * as discovery from './discovery'
import * as ops from './operations'

const BACKUP_GUIDE = `LazyBackup From→To: sourceKind/destinationKind are local|server|s3.
Call get_backup_schema for the full JSON Schema of the backup body (create_backup / update_backup fields).
sourceType: path | docker_volume (server or this host’s Docker) | database (postgres/mysql/mariadb/sqlite; local or server) | lazybackup_instance (local only; packs SQLite + keys).
S3 sources only support sourceType=path. Destinations are paths or S3 prefixes.
lazybackup_instance may use Bro destinations; instanceBackupPassphrase wraps the archive (required for Bro and other non-local destinations, never age-vault encrypted).
Versioned destinations: versionRetentionMode=count keeps the newest versionsToKeep; versionRetentionMode=gfs keeps the newest copy per day/week/month (gfsKeepDaily/gfsKeepWeekly/gfsKeepMonthly, at least one > 0). New backups keep versions by default: omitted enableVersioning defaults to true (false when enableFileRetention or deleteExtraneous is true; Bro Space peer destinations default to true) and omitted versionsToKeep defaults to 7; explicit values win and update_backup keeps stored values when omitted.
SSH key required on every server endpoint used in a transfer.
preserveMetadata=true (default false) adds rsync -H -A -X -S --numeric-ids on plain path backups between local/SSH server endpoints (hard links, ACLs, xattrs, sparse files, numeric ids); rejected with enableDedup, enableEncryption, S3/Bro destinations or non-path backups; linked copies inherit their parent's value.
A path, docker_volume or database run whose source has no files/tables fails without touching the destination when an earlier successful run of the same source had some (usually an unmounted disk or an empty database). Fix the source first; set allowEmptySource=true (default false) only when the user confirms the source is meant to be empty.
includePaths (sourceType=path on local/server only, newline-separated relative paths, literal names, max 200) copies only those files/folders under the source; absolute paths inside sourcePath are stored relative; excludePatterns still apply inside them. Missing paths fail the run before the destination is touched (allowEmptySource only warns). Not supported for S3 sources; linked copies ignore it.
successPingUrl (nullable) is an extra success ping URL sent as well as the global success ping; same URL/tag rules as the global one.
stopContainers (string array, path/docker_volume on local/server) stops those Docker containers while the source is copied and starts them again (newest started first stopped, reverse order started), even on failure/cancel. stopVolumeContainers=true (docker_volume only) stops every running container using the volume. Missing container names fail before stopping anything; AutoRemove containers and the LazyBackup container are refused. Setting/changing them requires remote_exec.`

const DISCOVER_FIRST = `Never invent server names, volume names, container names, or IDs.
Always resolve with find_server / list_servers / list_docker_volumes / list_docker_containers first.
For database dumps prefer get_container_db_hints then test_database before create_backup.`

const REMOTE_EXEC_NOTE =
  'Requires API token remote_exec permission (or a browser session). Prefer this over setting preBackupCommands just to run a one-off command.'

function ctx(
  actor: AuditActor | undefined,
  canRemoteExec: boolean,
  canWrite: boolean,
  via: ops.McpOpsContext['via']
): ops.McpOpsContext {
  return { actor, canRemoteExec, canWrite, via }
}

export function registerLazyBackupTools(
  server: McpServer,
  options?: {
    actor?: AuditActor
    canRemoteExec?: boolean
    canWrite?: boolean
    via?: ops.McpOpsContext['via']
  }
) {
  const actor = options?.actor
  const canRemoteExec = options?.canRemoteExec ?? false
  const canWrite = options?.canWrite ?? true
  const via = options?.via ?? 'bearer'
  const c = ctx(actor, canRemoteExec, canWrite, via)

  // --- Discovery & verify (call these before create_*) ---

  server.registerTool(
    'find_server',
    {
      title: 'Find server',
      description: `Fuzzy-match configured SSH servers by name, host, or id. ${DISCOVER_FIRST}`,
      inputSchema: z.object({
        query: z.string().describe('User phrase, e.g. "wordpress prod" or a hostname'),
        limit: z.number().int().min(1).max(20).optional(),
      }),
    },
    async ({ query, limit }) => discovery.findServerOp(c, query, limit)
  )

  server.registerTool(
    'list_docker_volumes',
    {
      title: 'List Docker volumes',
      description:
        'List named Docker volumes on a server over SSH, or on this LazyBackup host when serverId is omitted. Use exact names for sourceType=docker_volume. Never invent volume names.',
      inputSchema: z.object({
        serverId: z
          .string()
          .optional()
          .describe('Server id from find_server or list_servers; omit for this LazyBackup host'),
      }),
    },
    async ({ serverId }) => discovery.listDockerVolumesOp(c, serverId)
  )

  server.registerTool(
    'list_docker_containers',
    {
      title: 'List Docker containers',
      description:
        'List running Docker containers on a server, or on this LazyBackup host when serverId is omitted. Use exact names for dbClient=docker. Never invent container names.',
      inputSchema: z.object({
        serverId: z
          .string()
          .optional()
          .describe('Server id; omit for this LazyBackup host'),
      }),
    },
    async ({ serverId }) => discovery.listDockerContainersOp(c, serverId)
  )

  server.registerTool(
    'get_container_db_hints',
    {
      title: 'Container DB hints',
      description:
        'Inspect a container and infer Postgres/MySQL/MariaDB engine, user, password, database from env. Call after list_docker_containers. Omit serverId for a container on this LazyBackup host.',
      inputSchema: z.object({
        serverId: z
          .string()
          .optional()
          .describe('Server id; omit for this LazyBackup host'),
        container: z.string().describe('Exact container name'),
      }),
    },
    async ({ serverId, container }) =>
      discovery.getContainerDbHintsOp(c, serverId, container)
  )

  server.registerTool(
    'test_server',
    {
      title: 'Test server',
      description:
        'SSH connectivity + rsync/scp (and related) capability check for a server. Call before relying on transfers.',
      inputSchema: z.object({
        serverId: z.string(),
      }),
    },
    async ({ serverId }) => discovery.testServerOp(c, serverId)
  )

  // --- Backups (read / probe; always registered) ---

  server.registerTool(
    'list_backups',
    {
      title: 'List backups',
      description: `List all backup configurations with endpoints. ${BACKUP_GUIDE}`,
      inputSchema: z.object({}),
    },
    async () => ops.listBackupsOp(c)
  )

  server.registerTool(
    'get_backup',
    {
      title: 'Get backup',
      description: 'Get one backup configuration by id.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
      }),
    },
    async ({ id }) => ops.getBackupOp(c, id)
  )

  server.registerTool(
    'validate_backup',
    {
      title: 'Validate backup',
      description:
        'Probe source/destination endpoints without transferring data. Allowed for read_only tokens. Persists the last validation on the config.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
      }),
    },
    async ({ id }) => ops.validateBackupOp(c, id)
  )

  server.registerTool(
    'preview_retention',
    {
      title: 'Preview retention',
      description:
        'Read-only: list the destination with the same listing code retention uses and report which versions/files a policy would keep or delete, with the rule that keeps each one. Allowed for read_only tokens. Optional overrides preview unsaved changes (same validation as saving).',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
        enableVersioning: z.boolean().optional(),
        versionsToKeep: z.number().min(1).max(100).nullable().optional(),
        versionRetentionMode: z.enum(['count', 'gfs']).optional(),
        gfsKeepDaily: z.number().int().min(0).max(1000).nullable().optional(),
        gfsKeepWeekly: z.number().int().min(0).max(1000).nullable().optional(),
        gfsKeepMonthly: z.number().int().min(0).max(1000).nullable().optional(),
        enableFileRetention: z.boolean().optional(),
        retentionMaxAge: z.number().min(1).max(3650).nullable().optional(),
        retentionMaxAgeUnit: z.enum(['days', 'months']).nullable().optional(),
        retentionMinKeep: z.number().min(1).max(10000).nullable().optional(),
      }),
    },
    async ({ id, ...overrides }) => ops.previewRetentionOp(c, id, overrides)
  )

  server.registerTool(
    'scan_stored_runs',
    {
      title: 'Find backups in storage',
      description:
        'Read-only: scan only this backup\'s destination for backups that have no history row (archives with a final name, valid dedup manifests, S3 trees with their file list, plain local/SSH tree versions marked as possibly incomplete). Local, SSH key and S3 destinations only; not Bro Space or linked copies. Returns candidate ids for import_stored_runs. Allowed for read_only tokens.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
      }),
    },
    async ({ id }) => ops.scanStoredRunsOp(c, id)
  )

  server.registerTool(
    'verify_backup',
    {
      title: 'Verify deduplicated storage',
      description:
        'Read-only: start an asynchronous verification job for the deduplicated chunk store of a backup (manifests, indexes, pack sizes, every chunk resolves; readData=true reads every pack once and verifies its sha256 and every chunk blob). Quick checks are allowed for read_only tokens; deep checks are refused for read_only tokens. Waits by default; pass wait=false to return {verifyId, status:"running"} and follow GET /api/verifications/:id.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
        readData: z
          .boolean()
          .optional()
          .describe('Read every pack once and verify pack hashes and chunk blobs (slow; not for read_only tokens)'),
        wait: z
          .boolean()
          .optional()
          .describe('Wait for the verification to finish (default true). false returns {verifyId, status:"running"}.'),
      }),
    },
    async ({ id, readData, wait }) =>
      ops.verifyBackupOp(c, id, readData ?? false, wait !== false)
  )

  server.registerTool(
    'get_verification',
    {
      title: 'Get verification',
      description:
        'Read-only: get one verification or repair run by verifyId, including its log, parsed result and live progress while running. Allowed for read_only tokens.',
      inputSchema: z.object({
        id: z.string().describe('Verification run id (verifyId)'),
      }),
    },
    async ({ id }) => ops.getVerificationOp(c, id)
  )

  server.registerTool(
    'list_history',
    {
      title: 'List history',
      description: 'List recent backup history entries (log output truncated).',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional(),
        configId: z.string().optional(),
        status: z.enum(['running', 'success', 'failed']).optional(),
      }),
    },
    async (args) => ops.listHistoryOp(c, args)
  )

  server.registerTool(
    'get_history',
    {
      title: 'Get history',
      description:
        'Get one history entry with its log. Without logOffset returns the tail (last logLimit chars, default 4000, max 100000); pass logOffset to page from the start. Response includes logStart and logTotalChars. While running returns the live log (liveLog, livePhase).',
      inputSchema: z.object({
        id: z.string(),
        logOffset: z.number().int().min(0).optional(),
        logLimit: z.number().int().min(1).max(100000).optional(),
      }),
    },
    async ({ id, logOffset, logLimit }) =>
      ops.getHistoryOp(c, id, { logOffset, logLimit })
  )

  server.registerTool(
    'list_restores',
    {
      title: 'List restores',
      description:
        'List restore attempts newest first (same payload as GET /api/restores). Optional configId, historyId and limit (1-200, default 50); log output is omitted.',
      inputSchema: z.object({
        configId: z.string().optional(),
        historyId: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    },
    async (args) => ops.listRestoresOp(c, args)
  )

  server.registerTool(
    'get_restore',
    {
      title: 'Get restore',
      description:
        'Get one restore attempt including its log. Without logOffset returns the tail (last logLimit chars, default 4000, max 100000); pass logOffset to page from the start. Response includes logStart and logTotalChars. While running returns the live log (liveLog, livePhase).',
      inputSchema: z.object({
        id: z.string(),
        logOffset: z.number().int().min(0).optional(),
        logLimit: z.number().int().min(1).max(100000).optional(),
      }),
    },
    async ({ id, logOffset, logLimit }) =>
      ops.getRestoreOp(c, id, { logOffset, logLimit })
  )

  server.registerTool(
    'list_verifications',
    {
      title: 'List verifications',
      description:
        'List recent deduplicated-storage checks and repairs of a backup, with the last clean check. Use list_restore_tests for restore tests.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
      }),
    },
    async ({ id }) => ops.listVerificationsOp(c, id)
  )

  server.registerTool(
    'list_restore_tests',
    {
      title: 'List restore tests',
      description:
        'List recent restore tests of a backup, with the last successful one. Read the full log of one with get_verification.',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
      }),
    },
    async ({ id }) => ops.listRestoreTestsOp(c, id)
  )

  server.registerTool(
    'get_history_stats',
    {
      title: 'History statistics',
      description:
        'Backup history counts, success rate, average size, latest successful run and optional 10-run chart data (same payload as GET /api/history/stats).',
      inputSchema: z.object({
        chartData: z.boolean().optional(),
      }),
    },
    async ({ chartData }) => ops.getHistoryStatsOp(c, { chartData })
  )

  server.registerTool(
    'get_storage',
    {
      title: 'Storage summary',
      description:
        'Local backup storage totals and free space (cached), plus allowedLocalRoots (the folders a local destinationPath must be under) and inContainer (whether local paths are inside the LazyBackup container).',
      inputSchema: z.object({}),
    },
    async () => ops.getStorageOp(c)
  )

  server.registerTool(
    'get_backup_storage',
    {
      title: 'Backup destination storage',
      description:
        'Summarize files stored at one backup destination (same payload as GET /api/backups/:id/storage; cached, refresh=true re-measures once the cache is 60 s old).',
      inputSchema: z.object({
        id: z.string().describe('Backup config id'),
        refresh: z.boolean().optional(),
      }),
    },
    async ({ id, refresh }) => ops.getBackupStorageOp(c, id, { refresh })
  )

  server.registerTool(
    'get_settings',
    {
      title: 'Get settings',
      description:
        'Get instance settings as key/value pairs. Secrets and webhook/ping URLs are redacted for every MCP caller (Bearer-equivalent view).',
      inputSchema: z.object({}),
    },
    async () => ops.getSettingsOp(c)
  )

  server.registerTool(
    'get_notification_channels',
    {
      title: 'Get notification channels',
      description:
        'List extra notification channels (webhook and email). Email passwords are never returned (`hasPassword` instead).',
      inputSchema: z.object({}),
    },
    async () => ops.getNotificationChannelsOp(c)
  )

  server.registerTool(
    'get_backup_schema',
    {
      title: 'Get backup JSON Schema',
      description:
        'Return the JSON Schema for the create_backup / update_backup body (every field, enum, default and range). Call before create_backup/update_backup when unsure of field names or values.',
      inputSchema: z.object({}),
    },
    async () => ops.getBackupSchemaOp(c)
  )

  server.registerTool(
    'list_servers',
    {
      title: 'List servers',
      description: `List SSH servers (secrets redacted). Prefer find_server for a user phrase. ${DISCOVER_FIRST}`,
      inputSchema: z.object({}),
    },
    async () => ops.listServersOp(c)
  )

  server.registerTool(
    'list_s3_profiles',
    {
      title: 'List S3 profiles',
      description: 'List S3-compatible storage profiles (secrets redacted). Never invent profile ids.',
      inputSchema: z.object({}),
    },
    async () => ops.listS3ProfilesOp(c)
  )

  server.registerTool(
    'get_s3_profile',
    {
      title: 'Get S3 profile',
      description: 'Get one S3 storage profile by id (secrets redacted, access key masked) with backups using it.',
      inputSchema: z.object({
        id: z.string().describe('S3 profile id'),
      }),
    },
    async ({ id }) => ops.getS3ProfileOp(c, id)
  )

  server.registerTool(
    'test_s3_profile',
    {
      title: 'Test S3 profile',
      description: 'Test connectivity/credentials of an already-stored S3 profile by id (no persisting). Allowed for read_only tokens.',
      inputSchema: z.object({
        id: z.string().describe('S3 profile id'),
      }),
    },
    async ({ id }) => ops.testS3ProfileOp(c, id)
  )

  server.registerTool(
    'list_git_repos',
    {
      title: 'List Git repositories',
      description: 'List configured Git repositories (source backups use sourceKind=git, sourceType=git_repo, sourceGitRepoId). Never invent repo ids.',
      inputSchema: z.object({}),
    },
    async () => ops.listGitReposOp(c)
  )

  server.registerTool(
    'get_git_repo',
    {
      title: 'Get Git repository',
      description: 'Get one Git repository by id with backups using it.',
      inputSchema: z.object({
        id: z.string().describe('Git repository id'),
      }),
    },
    async ({ id }) => ops.getGitRepoOp(c, id)
  )

  server.registerTool(
    'test_git_repo',
    {
      title: 'Test Git repository',
      description: 'Probe git ls-remote of an already-stored Git repository by id. Allowed for read_only tokens.',
      inputSchema: z.object({
        id: z.string().describe('Git repository id'),
      }),
    },
    async ({ id }) => ops.testGitRepoOp(c, id)
  )

  server.registerTool(
    'list_ssh_keys',
    {
      title: 'List SSH keys',
      description: 'List stored SSH keys with usage by servers/Git repositories (private key material is never returned).',
      inputSchema: z.object({}),
    },
    async () => ops.listSshKeysOp(c)
  )

  server.registerTool(
    'get_ssh_key',
    {
      title: 'Get SSH key',
      description: 'Get one stored SSH key by id with usage (private key material is never returned).',
      inputSchema: z.object({
        id: z.string().describe('SSH key id'),
      }),
    },
    async ({ id }) => ops.getSshKeyOp(c, id)
  )

  server.registerTool(
    'get_ssh_key_install_command',
    {
      title: 'Get SSH key install command',
      description: 'Derive the public key for a stored SSH key and return a paste-on-host authorized_keys install command (private key is never returned).',
      inputSchema: z.object({
        id: z.string().describe('SSH key id'),
      }),
    },
    async ({ id }) => ops.getSshKeyInstallCommandOp(c, id)
  )

  server.registerTool(
    'get_dashboard',
    {
      title: 'Dashboard summary',
      description: 'Counts of servers/backups and recent history.',
      inputSchema: z.object({}),
    },
    async () => ops.getDashboardOp(c)
  )

  server.registerTool(
    'get_status',
    {
      title: 'Operator status',
      description:
        'Safety posture checks (auth, encryption keys, alert channel, one restore point, same-machine copies, instance backup placement, restore proof per backup, latest failed runs including linked copies, overdue schedules). Allowed for read_only tokens.',
      inputSchema: z.object({}),
    },
    async () => ops.getStatusOp(c)
  )

  // Mutating tools omitted from tools/list when the token is read_only (still denied at call time).
  if (canWrite) {
    server.registerTool(
      'import_stored_runs',
      {
        title: 'Import backups from storage',
        description:
          'Write tool: import backups found by scan_stored_runs as successful history rows. Each row uses the current config snapshot with the stored file\'s own encryption and dedup format; its log says "Imported from storage on <date>". Imported versions count for retention (the next run may delete older ones) and their dedup chunks stay protected from garbage collection. Requires confirm=true; refuses (409) while a backup, restore or repair of this config is active. Repeating it is safe: imported names are skipped.',
        inputSchema: z.object({
          id: z.string().describe('Backup config id'),
          ids: z.array(z.string()).describe('Candidate ids from scan_stored_runs'),
          confirm: z.boolean().describe('Must be true to import'),
        }),
      },
      async ({ id, ids, confirm }) => ops.importStoredRunsOp(c, id, ids, confirm)
    )

    server.registerTool(
      'test_database',
      {
        title: 'Test database connection',
        description:
          'Run SELECT 1 via native client or docker exec without saving a backup. Call after get_container_db_hints and before create_backup for database sources. Ad-hoc credentials are not available to read_only tokens — use validate_backup on a stored config instead.',
        inputSchema: z.object({
          sourceKind: z.enum(['local', 'server']).default('server'),
          serverId: z.string().optional(),
          dbEngine: z.enum(['postgres', 'mysql', 'mariadb', 'sqlite']),
          dbClient: z.enum(['native', 'docker']),
          dbContainer: z.string().optional(),
          dbHost: z
            .string()
            .optional()
            .describe(
              'DB hostname as seen by the dump client. For dbClient=docker this is from inside the container (127.0.0.1, docker-network name, or VPS private IP).'
            ),
          dbPort: z.number().int().optional(),
          dbUser: z.string().optional(),
          dbPassword: z.string().optional(),
          sourcePath: z.string().describe('Database name, or filesystem path when dbEngine=sqlite'),
        }),
      },
      async (args) => discovery.testDatabaseOp(c, args)
    )

    server.registerTool(
      'list_databases',
      {
        title: 'List databases',
        description:
          'List databases on the server (PostgreSQL, MySQL or MariaDB) via native client or docker exec without saving a backup. Hidden: template0, template1, information_schema, performance_schema, mysql, sys. postgres is kept (usually empty). Same connection fields as test_database; no database name needed. Call before create_backups with databaseName items. Ad-hoc probe: not available to read_only tokens.',
        inputSchema: z.object({
          sourceKind: z.enum(['local', 'server']).default('server'),
          serverId: z.string().optional(),
          dbEngine: z.enum(['postgres', 'mysql', 'mariadb']),
          dbClient: z.enum(['native', 'docker']),
          dbContainer: z.string().optional(),
          dbHost: z.string().optional(),
          dbPort: z.number().int().optional(),
          dbUser: z.string().optional(),
          dbPassword: z.string().optional(),
        }),
      },
      async (args) => discovery.listDatabasesOp(c, args)
    )

    server.registerTool(
      'list_backup_files',
      {
        title: 'List backup files',
        description:
          'List or search the files inside a successful path or docker_volume backup run (artifact contents are data, so tokens with read_only do not see or call this tool). Returns {status:"ready",entries,nextCursor}, or {status:"indexing"} while an archive index is being built in the background, or {status:"waiting",recallId} when a Bro Space recall is pending.',
        inputSchema: z.object({
          historyId: z.string().describe('History entry id'),
          path: z.string().optional().describe('Directory relative to the backup root (omit for root)'),
          search: z.string().optional().describe('Case-insensitive substring search'),
          cursor: z.string().optional().describe('nextCursor from the previous page'),
          limit: z.number().int().min(1).max(500).optional(),
        }),
      },
      async ({ historyId, path, search, cursor, limit }) =>
        ops.listBackupFilesOp(c, historyId, { path, search, cursor, limit })
    )

    server.registerTool(
      'create_backup',
      {
        title: 'Create backup',
        description: `Create a backup configuration. ${BACKUP_GUIDE}
Call get_backup_schema for the full JSON Schema of the config body before creating.
${DISCOVER_FIRST}
Required: name, sourceKind, destinationKind, sourceType, sourcePath, destinationPath, schedule (5-field cron).
When sourceKind=server set serverId from find_server; for docker_volume use list_docker_volumes; for database use get_container_db_hints + test_database.
Linked copy ("also copy to…"): pass copyOfConfigId (parent backup id) plus name, destination fields, destinationPath, enableEncryption and retention; source fields and schedule are ignored. The parent must not be a copy or a Bro Space peer; its destination must differ from the copy's.
Setting or changing preBackupCommands, postBackupCommands or onFailureCommands requires remote_exec (prefer exec_command for one-off shell). Setting or changing stopContainers / stopVolumeContainers needs remote_exec too.`,
        inputSchema: z.object({
          config: z
            .record(z.string(), z.unknown())
            .describe('Backup config object matching the LazyBackup API schema'),
        }),
      },
      async ({ config }) => ops.createBackupOp(c, config)
    )

    server.registerTool(
      'create_backups',
      {
        title: 'Create several backups',
        description: `Create one ordinary backup configuration per selected Docker volume or database (PostgreSQL, MySQL or MariaDB; not SQLite) in a single request (1–100 items). The template is a normal backup create body (same fields as create_backup); each item replaces sourcePath with its volume/database name, names the backup "<template name> - <item>" (just the item when the template name is empty) and sets destinationPath to "<template destination>/<slug of item>". All items are validated first and inserted together, or none. Use list_docker_volumes or list_databases to get exact item names. ${DISCOVER_FIRST}`,
        inputSchema: z.object({
          template: z
            .record(z.string(), z.unknown())
            .describe('Backup config template matching the LazyBackup API schema'),
          items: z
            .array(
              z.object({
                volumeName: z.string().optional(),
                databaseName: z.string().optional(),
              })
            )
            .min(1)
            .max(100)
            .describe('Select one volumeName (docker_volume template) or databaseName (database template) per backup'),
        }),
      },
      async ({ template, items }) => ops.createBackupsOp(c, { template, items })
    )

    server.registerTool(
      'update_backup',
      {
        title: 'Update backup',
        description: `Partially update a backup configuration by id: omitted fields keep their stored values, explicit null clears/resets (blank secrets keep the stored secret). ${BACKUP_GUIDE}
Call get_backup_schema for the full JSON Schema of the config body.
copyOfConfigId cannot be changed after creation (a copy's source comes from its parent). Setting or changing preBackupCommands, postBackupCommands, onFailureCommands, stopContainers or stopVolumeContainers requires remote_exec.`,
        inputSchema: z.object({
          id: z.string(),
          config: z.record(z.string(), z.unknown()),
        }),
      },
      async ({ id, config }) => ops.updateBackupOp(c, id, config)
    )

    server.registerTool(
      'delete_backup',
      {
        title: 'Delete backup',
        description: 'Delete a backup configuration. Requires confirm=true.',
        inputSchema: z.object({
          id: z.string(),
          confirm: z.boolean().describe('Must be true to delete'),
        }),
      },
      async ({ id, confirm }) => ops.deleteBackupOp(c, id, confirm)
    )

    server.registerTool(
      'run_backup',
      {
        title: 'Run backup',
        description: 'Start a backup run immediately. Returns historyId.',
        inputSchema: z.object({
          id: z.string().describe('Backup config id'),
        }),
      },
      async ({ id }) => ops.runBackupOp(c, id)
    )

    server.registerTool(
      'cancel_run',
      {
        title: 'Cancel running backup',
        description:
          'Stop a running backup or linked copy. It ends failed with "Cancelled by user" and does not fire the failure webhook; on-failure commands run with LB_STATUS=cancelled only if the run had started its pre-backup commands. Use get_history/list_history to find a running historyId.',
        inputSchema: z.object({
          id: z.string().describe('History entry id of the running run'),
        }),
      },
      async ({ id }) => ops.cancelRunOp(c, id)
    )

    server.registerTool(
      'toggle_backup',
      {
        title: 'Toggle backup',
        description: 'Enable or disable a backup schedule. Omit enabled to flip.',
        inputSchema: z.object({
          id: z.string(),
          enabled: z.boolean().optional(),
        }),
      },
      async ({ id, enabled }) => ops.toggleBackupOp(c, id, enabled)
    )

    server.registerTool(
      'test_restore',
      {
        title: 'Restore test',
        description:
          'Restore a backup run into a disposable target and check that it actually loads (database dumps load into a temporary container, archives extract to a temp dir, Git mirrors run git fsck, path trees are sampled and counted). Never writes to the source, destination, database or volume. Waits by default; pass wait=false to return {verifyId, status:"running"} and follow get_verification. Not available for read_only tokens.',
        inputSchema: z.object({
          id: z.string().describe('Backup config id'),
          historyId: z
            .string()
            .optional()
            .describe('Specific successful history run to test (default: latest successful run)'),
          wait: z
            .boolean()
            .optional()
            .describe('Wait for the restore test to finish (default true).'),
        }),
      },
      async ({ id, historyId, wait }) =>
        ops.testRestoreOp(c, id, historyId ?? null, wait !== false)
    )

    server.registerTool(
      'repair_backup',
      {
        title: 'Repair deduplicated storage',
        description:
          'Write tool: repair the damage found by the latest finished verification of a backup (re-verify candidates, salvage healthy chunks into fresh packs, retire damaged indexes so the next backup uploads missing chunks again). Requires confirm=true. Waits by default; pass wait=false to return {verifyId, status:"running"}.',
        inputSchema: z.object({
          id: z.string().describe('Backup config id'),
          confirm: z.boolean().describe('Must be true to repair'),
          wait: z
            .boolean()
            .optional()
            .describe('Wait for the repair to finish (default true). false returns {verifyId, status:"running"}.'),
        }),
      },
      async ({ id, confirm, wait }) =>
        ops.repairBackupOp(c, id, confirm, wait !== false)
    )

    server.registerTool(
      'cancel_restore',
      {
        title: 'Cancel running restore',
        description:
          'Stop a running restore. It ends failed with "Cancelled by user" and the target may be partially modified. Use GET /api/restores or the restoreId returned by restore_history.',
        inputSchema: z.object({
          id: z.string().describe('Restore run id (restoreId) of the running restore'),
        }),
      },
      async ({ id }) => ops.cancelRestoreOp(c, id)
    )

    server.registerTool(
      'restore_history',
      {
        title: 'Restore history',
        description:
          'Restore a successful path, database, docker_volume, or git_repo backup. Requires confirm=true. Optional targetPath, volumeName, databaseName, or targetServerId overrides (retarget). Database restores (Postgres/MySQL/MariaDB) also accept databaseTarget { client?, container?, host?, port?, user?, password? } to use other connection settings on the target (leave password out to use the saved one) and createDatabase=true to create the database if missing after the dump passed its checks. Waits by default; pass wait=false to start the async restore and follow it with GET /api/restores/:id or cancel_restore.',
        inputSchema: z.object({
          id: z.string().describe('History entry id'),
          confirm: z.boolean(),
          targetPath: z.string().optional(),
          volumeName: z.string().optional(),
          databaseName: z.string().optional(),
          databaseTarget: z
            .object({
              client: z.enum(['native', 'docker']).optional(),
              container: z.string().optional(),
              host: z.string().optional(),
              port: z.number().int().min(1).max(65535).optional(),
              user: z.string().optional(),
              password: z
                .string()
                .optional()
                .describe('Omit or leave empty to use the saved password'),
            })
            .optional()
            .describe(
              'Connection on the target for a database restore; omitted fields use the run’s settings'
            ),
          createDatabase: z
            .boolean()
            .optional()
            .describe(
              'Create the target database if it does not exist (Postgres/MySQL/MariaDB; after the dump is verified)'
            ),
          targetServerId: z
            .string()
            .optional()
            .describe('Restore onto this server instead of the original source'),
          includePaths: z
            .array(z.string())
            .min(1)
            .max(1000)
            .optional()
            .describe(
              'Selective restore (path and docker_volume only): relative paths to restore instead of the whole backup'
            ),
          acceptChangedArtifact: z
            .boolean()
            .optional()
            .describe(
              'Only after a restore was refused because the stored file is not the one this run recorded, and the user confirms it: a later run wrote it, so its date and settings are unknown. Damaged files are still refused. Whole backups only.'
            ),
          wait: z
            .boolean()
            .optional()
            .describe(
              'Wait for the restore to finish (default true). false returns {restoreId, status:"running"} immediately.'
            ),
        }),
      },
      async ({
        id,
        confirm,
        targetPath,
        volumeName,
        databaseName,
        databaseTarget,
        createDatabase,
        targetServerId,
        includePaths,
        acceptChangedArtifact,
        wait,
      }) =>
        ops.restoreHistoryOp(c, id, confirm, {
          targetPath,
          volumeName,
          databaseName,
          databaseTarget,
          createDatabase,
          targetServerId,
          includePaths,
          acceptChangedArtifact,
          wait,
        })
    )

    server.registerTool(
      'create_server',
      {
        title: 'Create server',
        description:
          'Create an SSH server. Transfers require key auth (privateKey, sshKeyId, or systemKeyPath). Call test_server after create.',
        inputSchema: z.object({
          name: z.string(),
          host: z.string(),
          port: z.number().int().optional(),
          username: z.string(),
          authType: z.enum(['password', 'key']),
          password: z.string().optional(),
          privateKey: z.string().optional(),
          sshKeyId: z.string().optional(),
          systemKeyPath: z.string().optional(),
        }),
      },
      async (args) => ops.createServerOp(c, args)
    )

    server.registerTool(
      'update_server',
      {
        title: 'Update server',
        description:
          'Partially update an SSH server by id: omitted fields keep their stored values, blank password/privateKey keep the stored secret, null clears key references. Changing to password or key auth validates the effective credentials.',
        inputSchema: z.object({
          id: z.string(),
          name: z.string().optional(),
          host: z.string().optional(),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().optional(),
          authType: z.enum(['password', 'key']).optional(),
          password: z.string().nullable().optional(),
          privateKey: z.string().nullable().optional(),
          sshKeyId: z.string().nullable().optional(),
          systemKeyPath: z.string().nullable().optional(),
        }),
      },
      async ({ id, ...rest }) => ops.updateServerOp(c, id, rest)
    )

    server.registerTool(
      'convert_server_to_key',
      {
        title: 'Switch server to SSH key',
        description:
          'Generate an SSH key in the vault, install it on a password-only server with the saved password, verify key login, and switch the server to key authentication. The server keeps its own password login; LazyBackup stops storing the password. Required before backups that move data through this server.',
        inputSchema: z.object({
          serverId: z.string().describe('Server id from find_server or list_servers'),
        }),
      },
      async ({ serverId }) => ops.convertServerToKeyOp(c, serverId)
    )

    server.registerTool(
      'delete_server',
      {
        title: 'Delete server',
        description: 'Delete a server. Requires confirm=true. Fails if backups still reference it.',
        inputSchema: z.object({
          id: z.string(),
          confirm: z.boolean(),
        }),
      },
      async ({ id, confirm }) => ops.deleteServerOp(c, id, confirm)
    )

    server.registerTool(
      'create_s3_profile',
      {
        title: 'Create S3 profile',
        description:
          'Create an S3-compatible storage profile. Private (LAN) endpoints need allowPrivateEndpoint=true (set with a remote_exec token) or ALLOW_PRIVATE_S3_ENDPOINTS=true; loopback, link-local and metadata addresses stay refused. Never call test_s3_profile with caller-invented credentials; use this then test_s3_profile by id. The secret is never returned.',
        inputSchema: z.object({
          name: z.string(),
          endpoint: z.string(),
          region: z.string().optional(),
          bucket: z.string(),
          accessKeyId: z.string(),
          secretAccessKey: z.string(),
          forcePathStyle: z.boolean().optional(),
          allowPrivateEndpoint: z.boolean().optional(),
        }),
      },
      async (args) => ops.createS3ProfileOp(c, args)
    )

    server.registerTool(
      'update_s3_profile',
      {
        title: 'Update S3 profile',
        description:
          'Partially update an S3 profile by id: omitted fields keep stored values, blank/omitted secretAccessKey keeps the stored secret. Incoming endpoint/bucket are validated (private endpoints need allowPrivateEndpoint=true or ALLOW_PRIVATE_S3_ENDPOINTS=true; setting allowPrivateEndpoint needs remote_exec); old stored values do not block unrelated edits.',
        inputSchema: z.object({
          id: z.string(),
          name: z.string().optional(),
          endpoint: z.string().optional(),
          region: z.string().optional(),
          bucket: z.string().optional(),
          accessKeyId: z.string().optional(),
          secretAccessKey: z.string().optional(),
          forcePathStyle: z.boolean().optional(),
          allowPrivateEndpoint: z.boolean().optional(),
        }),
      },
      async ({ id, ...rest }) => ops.updateS3ProfileOp(c, id, rest)
    )

    server.registerTool(
      'delete_s3_profile',
      {
        title: 'Delete S3 profile',
        description: 'Delete an S3 profile. Requires confirm=true. Fails if backups still use it.',
        inputSchema: z.object({
          id: z.string(),
          confirm: z.boolean(),
        }),
      },
      async ({ id, confirm }) => ops.deleteS3ProfileOp(c, id, confirm)
    )

    server.registerTool(
      'create_git_repo',
      {
        title: 'Create Git repository',
        description:
          'Create a Git repository connection for git_repo source backups. SSH Git URLs require sshKeyId from list_ssh_keys.',
        inputSchema: z.object({
          name: z.string(),
          url: z.string(),
          sshKeyId: z.string().nullable().optional(),
        }),
      },
      async (args) => ops.createGitRepoOp(c, args)
    )

    server.registerTool(
      'update_git_repo',
      {
        title: 'Update Git repository',
        description:
          'Partially update a Git repository by id: omitted fields keep stored values; explicit sshKeyId=null clears the key (SSH URLs still require a key).',
        inputSchema: z.object({
          id: z.string(),
          name: z.string().optional(),
          url: z.string().optional(),
          sshKeyId: z.string().nullable().optional(),
        }),
      },
      async ({ id, ...rest }) => ops.updateGitRepoOp(c, id, rest)
    )

    server.registerTool(
      'delete_git_repo',
      {
        title: 'Delete Git repository',
        description: 'Delete a Git repository connection. Requires confirm=true. Fails if backups still use it.',
        inputSchema: z.object({
          id: z.string(),
          confirm: z.boolean(),
        }),
      },
      async ({ id, confirm }) => ops.deleteGitRepoOp(c, id, confirm)
    )

    server.registerTool(
      'generate_ssh_key',
      {
        title: 'Generate SSH key',
        description:
          'Generate an Ed25519 SSH key pair in the vault and return its id, publicKey and a paste-on-host authorized_keys install command (private key material is never returned).',
        inputSchema: z.object({
          name: z.string().optional(),
          provisional: z.boolean().optional(),
        }),
      },
      async (args) => ops.generateSshKeyOp(c, args)
    )

    server.registerTool(
      'delete_ssh_key',
      {
        title: 'Delete SSH key',
        description: 'Delete a stored SSH key. Requires confirm=true. Fails if servers or Git repositories use it.',
        inputSchema: z.object({
          id: z.string(),
          confirm: z.boolean(),
        }),
      },
      async ({ id, confirm }) => ops.deleteSshKeyOp(c, id, confirm)
    )

    server.registerTool(
      'delete_history',
      {
        title: 'Delete history entry',
        description:
          'Delete one backup history entry (queues peer deletes and drops archive caches). Requires confirm=true.',
        inputSchema: z.object({
          id: z.string().describe('History entry id'),
          confirm: z.boolean(),
        }),
      },
      async ({ id, confirm }) => ops.deleteHistoryOp(c, id, confirm)
    )

    server.registerTool(
      'resume_schedules',
      {
        title: 'Resume schedules after a recovery',
        description:
          'Start schedules, retries, verification and retention on an instance recovered from a backup (get_status shows the schedules-paused check). Only when the user confirms the original instance is off: two instances with the same backups delete each other\'s files. Requires confirm=true.',
        inputSchema: z.object({ confirm: z.boolean() }),
      },
      async ({ confirm }) => ops.resumeSchedulesOp(c, confirm)
    )

    server.registerTool(
      'run_maintenance',
      {
        title: 'Run maintenance',
        description:
          'Run one history-maintenance pass now (retention pruning, log trim, orphan cache cleanup; same as POST /api/settings/maintenance).',
        inputSchema: z.object({}),
      },
      async () => ops.runMaintenanceOp(c)
    )

    server.registerTool(
      'cancel_verification',
      {
        title: 'Cancel verification',
        description:
          'Cancel a running or waiting verification/repair/restore-test job by id (same as POST /api/verifications/:id/cancel).',
        inputSchema: z.object({
          id: z.string().describe('Verification run id (verifyId)'),
        }),
      },
      async ({ id }) => ops.cancelVerificationOp(c, id)
    )
  }

  // Only advertise shell when the token/session may run it.
  if (canRemoteExec) {
    server.registerTool(
      'exec_command',
      {
        title: 'Execute remote command',
        description: `Run a shell command over SSH on a configured server. ${REMOTE_EXEC_NOTE} Requires confirm=true. Output may be truncated.`,
        inputSchema: z.object({
          serverId: z.string().describe('Server id from find_server or list_servers'),
          command: z.string().min(1).describe('Shell command to run on the remote host'),
          confirm: z.boolean().describe('Must be true to execute'),
          timeoutMs: z
            .number()
            .int()
            .min(1000)
            .max(300_000)
            .optional()
            .describe('Optional timeout in ms (default 120000)'),
        }),
      },
      async ({ serverId, command, confirm, timeoutMs }) =>
        ops.execCommandOp(c, serverId, command, confirm, timeoutMs)
    )
  }

  server.registerResource(
    'backups',
    'lazybackup://backups',
    {
      title: 'Backups',
      description: 'Current backup configurations (JSON)',
      mimeType: 'application/json',
    },
    async () => {
      const result = await ops.listBackupsOp(c)
      return {
        contents: [
          {
            uri: 'lazybackup://backups',
            mimeType: 'application/json',
            text: result.content[0]?.text ?? '[]',
          },
        ],
      }
    }
  )

  server.registerResource(
    'recent-history',
    'lazybackup://history/recent',
    {
      title: 'Recent history',
      description: 'Recent backup history (JSON)',
      mimeType: 'application/json',
    },
    async () => {
      const result = await ops.listHistoryOp(c, { limit: 20 })
      return {
        contents: [
          {
            uri: 'lazybackup://history/recent',
            mimeType: 'application/json',
            text: result.content[0]?.text ?? '[]',
          },
        ],
      }
    }
  )
}

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AuditActor } from '@/lib/auth/audit'
import * as discovery from './discovery'
import * as ops from './operations'

const BACKUP_GUIDE = `LazyBackup From→To: sourceKind/destinationKind are local|server|s3.
sourceType: path | docker_volume (server or this host’s Docker) | database (postgres/mysql/mariadb/sqlite; local or server) | lazybackup_instance (local only; packs SQLite + keys).
S3 sources only support sourceType=path. Destinations are paths or S3 prefixes.
lazybackup_instance may use Bro destinations; instanceBackupPassphrase wraps the archive (required for Bro and other non-local destinations, never age-vault encrypted).
Versioned destinations: versionRetentionMode=count keeps the newest versionsToKeep; versionRetentionMode=gfs keeps the newest copy per day/week/month (gfsKeepDaily/gfsKeepWeekly/gfsKeepMonthly, at least one > 0).
SSH key required on every server endpoint used in a transfer.
preserveMetadata=true (default false) adds rsync -H -A -X -S --numeric-ids on plain path backups between local/SSH server endpoints (hard links, ACLs, xattrs, sparse files, numeric ids); rejected with enableDedup, enableEncryption, S3/Bro destinations or non-path backups; linked copies inherit their parent's value.`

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
        'List named Docker volumes on a server over SSH. Use exact names for sourceType=docker_volume. Never invent volume names.',
      inputSchema: z.object({
        serverId: z.string().describe('Server id from find_server or list_servers'),
      }),
    },
    async ({ serverId }) => discovery.listDockerVolumesOp(c, serverId)
  )

  server.registerTool(
    'list_docker_containers',
    {
      title: 'List Docker containers',
      description:
        'List running Docker containers on a server. Use exact names for dbClient=docker. Never invent container names.',
      inputSchema: z.object({
        serverId: z.string(),
      }),
    },
    async ({ serverId }) => discovery.listDockerContainersOp(c, serverId)
  )

  server.registerTool(
    'get_container_db_hints',
    {
      title: 'Container DB hints',
      description:
        'Inspect a container and infer Postgres/MySQL/MariaDB engine, user, password, database from env. Call after list_docker_containers.',
      inputSchema: z.object({
        serverId: z.string(),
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
      description: 'Get one history entry (log truncated).',
      inputSchema: z.object({
        id: z.string(),
      }),
    },
    async ({ id }) => ops.getHistoryOp(c, id)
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
        'Safety posture checks (auth, encryption, overdue schedules, failed runs). Allowed for read_only tokens.',
      inputSchema: z.object({}),
    },
    async () => ops.getStatusOp(c)
  )

  // Mutating tools omitted from tools/list when the token is read_only (still denied at call time).
  if (canWrite) {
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
${DISCOVER_FIRST}
Required: name, sourceKind, destinationKind, sourceType, sourcePath, destinationPath, schedule (5-field cron).
When sourceKind=server set serverId from find_server; for docker_volume use list_docker_volumes; for database use get_container_db_hints + test_database.
Linked copy ("also copy to…"): pass copyOfConfigId (parent backup id) plus name, destination fields, destinationPath, enableEncryption and retention; source fields and schedule are ignored. The parent must not be a copy or a Bro Space peer; its destination must differ from the copy's.
Setting or changing preBackupCommands, postBackupCommands or onFailureCommands requires remote_exec (prefer exec_command for one-off shell).`,
        inputSchema: z.object({
          config: z
            .record(z.string(), z.unknown())
            .describe('Backup config object matching the LazyBackup API schema'),
        }),
      },
      async ({ config }) => ops.createBackupOp(c, config)
    )

    server.registerTool(
      'update_backup',
      {
        title: 'Update backup',
        description: `Replace a backup configuration by id with a full config object. ${BACKUP_GUIDE} ${DISCOVER_FIRST}
copyOfConfigId cannot be changed after creation (a copy's source comes from its parent). Setting or changing preBackupCommands, postBackupCommands or onFailureCommands requires remote_exec.`,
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
          'Stop a running backup or linked copy. It ends failed with "Cancelled by user" and does not fire the failure webhook. Use get_history/list_history to find a running historyId.',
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
          'Restore a successful path, database, docker_volume, or git_repo backup. Requires confirm=true. Optional targetPath, volumeName, databaseName, or targetServerId overrides (retarget). Waits by default; pass wait=false to start the async restore and follow it with GET /api/restores/:id or cancel_restore.',
        inputSchema: z.object({
          id: z.string().describe('History entry id'),
          confirm: z.boolean(),
          targetPath: z.string().optional(),
          volumeName: z.string().optional(),
          databaseName: z.string().optional(),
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
          wait: z
            .boolean()
            .optional()
            .describe(
              'Wait for the restore to finish (default true). false returns {restoreId, status:"running"} immediately.'
            ),
        }),
      },
      async ({ id, confirm, targetPath, volumeName, databaseName, targetServerId, includePaths, wait }) =>
        ops.restoreHistoryOp(c, id, confirm, {
          targetPath,
          volumeName,
          databaseName,
          targetServerId,
          includePaths,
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
        description: 'Update an SSH server by id.',
        inputSchema: z.object({
          id: z.string(),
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

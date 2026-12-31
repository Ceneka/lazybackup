import { relations, sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';

// Application settings
export const settings = sqliteTable('settings', {
  id: text('id').primaryKey().notNull(),
  key: text('key').notNull().unique(),
  value: text('value'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// SSH Keys
export const sshKeys = sqliteTable('ssh_keys', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  privateKeyPath: text('private_key_path'),
  publicKeyPath: text('public_key_path'),
  privateKeyContent: text('private_key_content'),
  /** Created from a server/Git form; swept 24 h after creation if nothing uses it. */
  provisional: integer('provisional', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// Servers table (VPS connections)
export const servers = sqliteTable('servers', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull().default(22),
  username: text('username').notNull(),
  authType: text('auth_type', { enum: ['password', 'key'] }).notNull(),
  password: text('password'),
  privateKey: text('private_key'),
  sshKeyId: text('ssh_key_id').references(() => sshKeys.id, { onDelete: 'set null' }),
  systemKeyPath: text('system_key_path'), // Direct reference to a system SSH key path
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/** S3-compatible storage profiles (MinIO, R2, B2, AWS, …) */
export const s3Profiles = sqliteTable('s3_profiles', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  endpoint: text('endpoint').notNull(),
  region: text('region').notNull().default('us-east-1'),
  bucket: text('bucket').notNull(),
  accessKeyId: text('access_key_id').notNull(),
  secretAccessKey: text('secret_access_key').notNull(),
  forcePathStyle: integer('force_path_style', { mode: 'boolean' }).notNull().default(true),
  /** Per-profile opt-in for private (LAN) endpoints; loopback/link-local stay blocked. */
  allowPrivateEndpoint: integer('allow_private_endpoint', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/** Git remotes used as backup sources (clone --mirror on this host) */
export const gitRepos = sqliteTable('git_repos', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  /** ssh git@host:org/repo.git, ssh://…, or public https://… */
  url: text('url').notNull(),
  sshKeyId: text('ssh_key_id').references(() => sshKeys.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// Backup configurations
export const backupConfigs = sqliteTable('backup_configs', {
  id: text('id').primaryKey().notNull(),
  /** Where data is copied from: LazyBackup host, SSH server, S3, or Git remote */
  sourceKind: text('source_kind', { enum: ['local', 'server', 's3', 'git'] }).notNull().default('server'),
  /** Source server when sourceKind === 'server' */
  serverId: text('server_id').references(() => servers.id, { onDelete: 'cascade' }),
  /** Source S3 profile when sourceKind === 's3' */
  sourceS3ProfileId: text('source_s3_profile_id').references(() => s3Profiles.id, {
    onDelete: 'cascade',
  }),
  /** Source Git repo when sourceKind === 'git' */
  sourceGitRepoId: text('source_git_repo_id').references(() => gitRepos.id, {
    onDelete: 'cascade',
  }),
  /** Where data is copied to */
  destinationKind: text('destination_kind', { enum: ['local', 'server', 's3', 'peer'] })
    .notNull()
    .default('local'),
  /** Destination server when destinationKind === 'server' */
  destinationServerId: text('destination_server_id').references(() => servers.id, {
    onDelete: 'cascade',
  }),
  /** Destination S3 profile when destinationKind === 's3' */
  destinationS3ProfileId: text('destination_s3_profile_id').references(() => s3Profiles.id, {
    onDelete: 'cascade',
  }),
  /** Destination bro peer when destinationKind === 'peer' */
  destinationPeerId: text('destination_peer_id'),
  /**
   * Linked copy (3-2-1): this config copies the output of the referenced
   * parent backup instead of reading a source of its own. Parent dest kind
   * cannot be `peer`; chains are rejected. Deleting the parent deletes copies.
   */
  copyOfConfigId: text('copy_of_config_id').references(
    (): AnySQLiteColumn => backupConfigs.id,
    { onDelete: 'cascade' }
  ),
  name: text('name').notNull(),
  /**
   * 'path' | 'docker_volume' (server or local Docker) | 'database' (local or server; sourcePath = DB name)
   * | 'lazybackup_instance' (local only; packs SQLite + keys)
   * | 'git_repo' (clone --mirror on this host → .tar.gz)
   */
  sourceType: text('source_type', {
    enum: ['path', 'docker_volume', 'database', 'lazybackup_instance', 'git_repo'],
  })
    .notNull()
    .default('path'),
  sourcePath: text('source_path').notNull(),
  destinationPath: text('destination_path').notNull(),
  schedule: text('schedule').notNull(), // Cron expression
  excludePatterns: text('exclude_patterns'), // one pattern per line
  includePaths: text('include_paths'), // only these paths under the source, one per line
  preBackupCommands: text('pre_backup_commands'), // Commands to run before backup starts
  /** Commands to run after a successful run (never fail the backup) */
  postBackupCommands: text('post_backup_commands'),
  /** Commands to run when a run fails; on user cancel only if pre-backup commands started */
  onFailureCommands: text('on_failure_commands'),
  /** Database dump settings when sourceType === 'database' */
  dbEngine: text('db_engine', { enum: ['postgres', 'mysql', 'mariadb', 'sqlite'] }),
  dbClient: text('db_client', { enum: ['native', 'docker'] }),
  dbContainer: text('db_container'),
  dbHost: text('db_host'),
  dbPort: integer('db_port'),
  dbUser: text('db_user'),
  dbPassword: text('db_password'),
  /**
   * Optional age passphrase wrap for lazybackup_instance archives
   * (not the instance age key — avoids circular encrypt).
   */
  instanceBackupPassphrase: text('instance_backup_passphrase'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  /** Client-side age encryption before land (forced on for peer destinations) */
  enableEncryption: integer('enable_encryption', { mode: 'boolean' }).notNull().default(false),
  /** Content-defined chunk deduplication at the destination (not for instance) */
  enableDedup: integer('enable_dedup', { mode: 'boolean' }).notNull().default(false),
  /** rsync --delete: remove dest files that no longer exist at source (path transfers only) */
  deleteExtraneous: integer('delete_extraneous', { mode: 'boolean' }).notNull().default(false),
  /** rsync -H -A -X -S --numeric-ids on plain path trees (hard links, ACLs, xattrs, sparse, numeric ids) */
  preserveMetadata: integer('preserve_metadata', { mode: 'boolean' }).notNull().default(false),
  /** Let a run with no source files proceed even though earlier runs had some. */
  allowEmptySource: integer('allow_empty_source', { mode: 'boolean' }).notNull().default(false),
  /** Optional per-backup transfer cap in KiB/s (rsync --bwlimit unit); NULL = unlimited */
  bandwidthLimitKbps: integer('bandwidth_limit_kbps'),
  /** Optional wall-clock limit in minutes; NULL = no limit. Aborts a hung run. */
  runTimeoutMinutes: integer('run_timeout_minutes'),
  /** Container names stopped during a path/docker_volume run (JSON string array). */
  stopContainers: text('stop_containers', { mode: 'json' }).$type<string[] | null>(),
  /** Docker volumes only: stop every running container that uses the volume. */
  stopVolumeContainers: integer('stop_volume_containers', { mode: 'boolean' }).notNull().default(false),
  /** Scheduled restore test interval in days (NULL/0 = off; 1–365). */
  restoreTestIntervalDays: integer('restore_test_interval_days'),
  /** Optional Docker image used for restore-test database containers. */
  restoreTestImage: text('restore_test_image'),
  /** Optional extra success ping URL for this backup (same rules as the global one). */
  successPingUrl: text('success_ping_url'),
  enableVersioning: integer('enable_versioning', { mode: 'boolean' }).notNull().default(false),
  versionsToKeep: integer('versions_to_keep').default(5),
  /**
   * How versioned destinations prune: 'count' keeps the newest
   * `versionsToKeep`; 'gfs' keeps the newest copy per calendar day / ISO week /
   * month (grandfather-father-son). GFS numbers stay stored when switching back.
   */
  versionRetentionMode: text('version_retention_mode', { enum: ['count', 'gfs'] })
    .notNull()
    .default('count'),
  gfsKeepDaily: integer('gfs_keep_daily'),
  gfsKeepWeekly: integer('gfs_keep_weekly'),
  gfsKeepMonthly: integer('gfs_keep_monthly'),
  enableFileRetention: integer('enable_file_retention', { mode: 'boolean' }).notNull().default(false),
  retentionMaxAge: integer('retention_max_age').default(30),
  retentionMaxAgeUnit: text('retention_max_age_unit', { enum: ['days', 'months'] }).default('days'),
  retentionMinKeep: integer('retention_min_keep').default(5),
  /** Last POST /validate result (cleared when config is updated) */
  lastValidatedAt: integer('last_validated_at', { mode: 'timestamp' }),
  lastValidationOk: integer('last_validation_ok', { mode: 'boolean' }),
  /** JSON array of ValidateCheck */
  lastValidationChecks: text('last_validation_checks'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// Backup history
export const backupHistory = sqliteTable('backup_history', {
  id: text('id').primaryKey().notNull(),
  configId: text('config_id').notNull().references(() => backupConfigs.id, { onDelete: 'cascade' }),
  startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
  endTime: integer('end_time', { mode: 'timestamp' }),
  status: text('status', { enum: ['running', 'success', 'failed'] }).notNull(),
  fileCount: integer('file_count'),
  totalSize: integer('total_size'), // In bytes
  transferredSize: integer('transferred_size'), // In bytes
  /**
   * Bytes the run's artifact occupies at the destination (ciphertext if
   * encrypted; manifest + new packs for dedup). Null for path trees/legacy rows.
   */
  artifactSize: integer('artifact_size'), // In bytes
  errorMessage: text('error_message'),
  logOutput: text('log_output'),
  /** Local/remote/S3 path to artifact (.tar.gz / .sql.gz for volume|database, directory for path) */
  artifactPath: text('artifact_path'),
  /**
   * Version folder/prefix this run allocated (local/SSH path or `s3://…`), set
   * before the transfer starts. Retention uses it to tell folders of failed or
   * interrupted runs from complete versions; cleared once such a folder is
   * gone. Null for non-versioned, Bro and older runs. Internal: not in the API.
   */
  versionPath: text('version_path'),
  /**
   * Containers stopped by this run (JSON), persisted before stopping and
   * cleared once they were started again. Startup restarts leftovers. Internal:
   * not in the API/MCP.
   */
  stoppedContainers: text('stopped_containers'),
  /**
   * SHA-256 hex of the landed ciphertext (age blob, archive, or dump).
   * Used to detect peer store substitution on restore/recall.
   */
  artifactSha256: text('artifact_sha256'),
  /**
   * SHA-256 hex of the archive *before* encryption. A later run whose archive
   * hashes the same can skip the upload (non-versioned Bro/S3 only).
   */
  sourceSha256: text('source_sha256'),
  /** The source was unchanged, so this run reused the previous upload. */
  uploadSkipped: integer('upload_skipped', { mode: 'boolean' }).notNull().default(false),
  /** When these artifact bytes were really uploaded (skipped runs carry it forward). */
  artifactUploadedAt: integer('artifact_uploaded_at', { mode: 'timestamp' }),
  /**
   * Bro mailbox: artifact is staged locally and waiting for a verified ACK.
   * status stays `success` so existing UI/filters keep working.
   */
  mailboxPending: integer('mailbox_pending', { mode: 'boolean' }).notNull().default(false),
  /**
   * Bro retention: object was deleted on the peer after a verified delete ACK.
   * Also set when local/SSH/S3 version or file retention deletes this run's artifact.
   * Restore must fail clearly instead of hanging on recall.
   */
  artifactRemoved: integer('artifact_removed', { mode: 'boolean' }).notNull().default(false),
  /** Why the artifact is gone, e.g. "removed by version retention". */
  artifactRemovedReason: text('artifact_removed_reason'),
  /**
   * Bro Space delivery failure reason (peer refused the pull / ACK, quota, …).
   * Null while waiting or after a verified delivery. Surfaced as
   * `deliveryError` (legacy alias `mailboxError`) by the history APIs.
   */
  deliveryError: text('delivery_error'),
  /**
   * JSON restore-relevant config snapshot captured at run start (source and
   * destination endpoints/paths, type, db/volume name). Restores use this
   * instead of the live config. Null on legacy rows.
   */
  configSnapshot: text('config_snapshot'),
  /**
   * Server→server only: `direct` (ephemeral key, source rsyncs to dest) or
   * `relay` (through this host). Null for every other direction/type.
   */
  transferMode: text('transfer_mode', { enum: ['direct', 'relay'] }),
  /** Why the relay was used (probe failed, direct rsync failed, fixed type). */
  transferModeReason: text('transfer_mode_reason'),
  /**
   * Scheduled-run retry lifecycle for a failed row: `pending` (deferred
   * failure, controller deciding), `scheduled` (retry due at retryAt),
   * `recovered` (a later successful run of this config succeeded),
   * `exhausted` (terminal; alert delivered when no retry remains). Null for
   * manual runs and non-deferred failures.
   */
  retryState: text('retry_state', { enum: ['pending', 'scheduled', 'recovered', 'exhausted'] }),
  /** When the automatic retry is due (scheduled rows only). */
  retryAt: integer('retry_at', { mode: 'timestamp' }),
  /**
   * Automatic retry number of this run (1-based) for retry rows: 1 for the
   * first retry, 2 for the second, etc. 0 for the original scheduled/catch-up
   * run, null for runs the scheduler did not start (manual, linked copies, rows
   * older than this rule). Lets a restarted process resume the chain at the
   * right attempt, also when the restart interrupted the run itself.
   */
  retryAttempt: integer('retry_attempt'),
  /** Successful history row that recovered this failed attempt. */
  recoveredByHistoryId: text('recovered_by_history_id'),
  /**
   * JSON `{ missingChunks, damagedChunks, verifyRunId, detectedAt }` when the
   * latest verification found this run's manifest not restorable; null = no
   * known damage. Synced by verify/repair jobs.
   */
  artifactDamage: text('artifact_damage'),
  /**
   * Path/volume runs: the source had at least one included file. Null on other
   * types, legacy rows and when it could not be checked (empty-source guard).
   */
  sourceHasFiles: integer('source_has_files', { mode: 'boolean' }),
  /**
   * Successful runs: the log holds a line that needs attention
   * (`lib/backup/run-warnings.ts`). Null on failed and running rows.
   */
  hasWarnings: integer('has_warnings', { mode: 'boolean' }),
});

/**
 * Failure alerts waiting to be delivered (see `lib/notify/alert-outbox.ts`).
 * A row exists from just before the first attempt until the webhook accepts it
 * or it is given up on.
 */
export const alertOutbox = sqliteTable('alert_outbox', {
  /** `<event>:<run id>`, so one failure is one alert. */
  id: text('id').primaryKey().notNull(),
  /** Webhook payload as JSON; the URL and templates are read when sending. */
  payload: text('payload').notNull(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }).notNull(),
});

/**
 * Extra notification targets beyond the main failure webhook. `config` is JSON
 * (webhook URL/headers/body or SMTP settings; email password inside it is
 * never returned) and `events` is a JSON array of subscribed event names.
 */
export const notificationChannels = sqliteTable('notification_channels', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  type: text('type', { enum: ['webhook', 'email'] }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  config: text('config').notNull(),
  events: text('events').notNull(),
  lastError: text('last_error'),
  lastSentAt: integer('last_sent_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/**
 * Verification and repair jobs for deduplicated destinations. Written
 * `running` at start and always finished in a `finally` path. `waiting` is
 * used by Bro Space object checks (Part D): such rows survive restarts.
 */
export const verifyRuns = sqliteTable('verify_runs', {
  id: text('id').primaryKey().notNull(),
  configId: text('config_id')
    .notNull()
    .references(() => backupConfigs.id, { onDelete: 'cascade' }),
  /**
   * `verify` (dedup storage integrity), `repair` or `restore_test` (restore a
   * backup into a disposable target and check it loads).
   */
  kind: text('kind', { enum: ['verify', 'repair', 'restore_test'] }).notNull(),
  readData: integer('read_data', { mode: 'boolean' }).notNull().default(false),
  startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
  endTime: integer('end_time', { mode: 'timestamp' }),
  status: text('status', {
    // `unavailable`: restore test could not run here (no Docker / no temp
    // space / unsupported destination). Not a damaged backup.
    enum: ['running', 'waiting', 'ok', 'problems', 'failed', 'unavailable'],
  }).notNull(),
  /** JSON result: verify payload, or `{ repair, verify }` for repairs. */
  result: text('result'),
  errorMessage: text('error_message'),
  /** Same 512 KiB cap as backup history (tail kept). */
  logOutput: text('log_output'),
  /** `session`, `mcp`, token name, `schedule`, or `after-run`. */
  triggeredBy: text('triggered_by'),
});

/**
 * One on-disk object check requested from a Bro Space peer while verifying a
 * deduplicated backup (Part D). Rows are created when a verify job enters
 * `waiting` and completed by POST /api/peers/agent/check (mailbox) or checked
 * synchronously via POST /api/peers/store/check (direct). Deleting the run
 * cascades its checks; cancelling/expiring a waiting run drops its pending rows.
 */
export const peerChecks = sqliteTable(
  'peer_checks',
  {
    id: text('id').primaryKey().notNull(),
    peerId: text('peer_id')
      .notNull()
      .references(() => peers.id, { onDelete: 'cascade' }),
    verifyRunId: text('verify_run_id')
      .notNull()
      .references(() => verifyRuns.id, { onDelete: 'cascade' }),
    objectKey: text('object_key').notNull(),
    expectSize: integer('expect_size').notNull(),
    expectSha256: text('expect_sha256').notNull(),
    /** True when the friend hashes its own copy (deep verify or known-damage recheck). */
    hash: integer('hash', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: ['pending', 'done'] }).notNull().default('pending'),
    exists: integer('exists', { mode: 'boolean' }),
    size: integer('size'),
    sha256: text('sha256'),
    error: text('error'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    index('idx_peer_checks_peer_status').on(t.peerId, t.status),
    index('idx_peer_checks_run_status').on(t.verifyRunId, t.status),
  ]
);

/**
 * Restore attempts, one row per `POST /api/history/[id]/restore` (and MCP
 * `restore_history`). Written `running` at start and finished in `finally` so
 * Status/metrics can tell whether restores actually work.
 */
export const restoreRuns = sqliteTable('restore_runs', {
  id: text('id').primaryKey().notNull(),
  /** Run that was restored; null after its history row is deleted. */
  historyId: text('history_id').references(() => backupHistory.id, {
    onDelete: 'set null',
  }),
  configId: text('config_id')
    .notNull()
    .references(() => backupConfigs.id, { onDelete: 'cascade' }),
  /** Snapshot source type: path | docker_volume | database | git_repo. */
  sourceType: text('source_type').notNull(),
  /** JSON RestoreTargetSummary: host kind/server id/path/database/volume/retargeted. */
  targetSummary: text('target_summary'),
  startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
  endTime: integer('end_time', { mode: 'timestamp' }),
  status: text('status', { enum: ['running', 'success', 'failed'] }).notNull(),
  errorMessage: text('error_message'),
  /** Same 512 KiB cap as backup history (tail kept). */
  logOutput: text('log_output'),
  /** `session`, `mcp`, or the API token name. */
  triggeredBy: text('triggered_by'),
});

/** Machine API tokens for MCP / Bearer auth (hash only; plaintext shown once) */
export const apiTokens = sqliteTable('api_tokens', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  /** SHA-256 hash of the full token */
  tokenHash: text('token_hash').notNull(),
  /** First characters for UI display, e.g. lb_xxxx… */
  tokenPrefix: text('token_prefix').notNull(),
  /** JSON array of ApiTokenPermission, e.g. ["remote_exec"], ["read_only"], or ["read_only","authorize_keys"] */
  permissions: text('permissions').notNull().default('[]'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
  revokedAt: integer('revoked_at', { mode: 'timestamp' }),
});

/** Audit trail for Bearer / MCP actions (no secrets) */
export const auditLog = sqliteTable('audit_log', {
  id: text('id').primaryKey().notNull(),
  /** api token id when Bearer-authenticated; null for session or unknown */
  tokenId: text('token_id').references(() => apiTokens.id, { onDelete: 'set null' }),
  tokenName: text('token_name'),
  action: text('action').notNull(),
  detail: text('detail'),
  ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/**
 * Paired LazyBackup instances for bro↔bro storage (1:1 reciprocal quota).
 * Each side stores a row for the other peer.
 */
export const peers = sqliteTable('peers', {
  id: text('id').primaryKey().notNull(),
  /** Display name (bro's chosen label or hostname) */
  name: text('name').notNull(),
  /**
   * Base URL of the remote mailbox host (https://… or http://…).
   * Empty for LazyBro clients (outbound-only; we never dial them).
   */
  remoteBaseUrl: text('remote_base_url').notNull().default(''),
  /** Peer id on the remote instance */
  remotePeerId: text('remote_peer_id'),
  /** Bearer token we present when calling the remote (plaintext; treat as secret) */
  outboundToken: text('outbound_token'),
  /** SHA-256 hash of the token the remote presents when calling us */
  inboundTokenHash: text('inbound_token_hash').notNull(),
  /** First chars of inbound token for UI */
  inboundTokenPrefix: text('inbound_token_prefix').notNull(),
  /**
   * Plaintext of the inbound token (recovery kit). Same trust level as
   * outboundToken. Null on legacy pairs made before this column existed.
   */
  inboundToken: text('inbound_token'),
  /** Legacy-pair rotation in progress: replacement inbound token (plaintext). */
  pendingInboundToken: text('pending_inbound_token'),
  /** SHA-256 of pendingInboundToken; accepted alongside inboundTokenHash until promoted. */
  pendingInboundTokenHash: text('pending_inbound_token_hash'),
  /** Agreed 1:1 quota in bytes (same on both sides) */
  quotaBytes: integer('quota_bytes').notNull(),
  /** Bytes currently stored by the remote peer on this host */
  usedBytes: integer('used_bytes').notNull().default(0),
  /**
   * mailbox = stage locally + peer pulls (default for new pairs).
   * direct = legacy live PUT to remote /api/peers/store.
   */
  transport: text('transport', { enum: ['mailbox', 'direct'] })
    .notNull()
    .default('mailbox'),
  /**
   * pending = invite not yet accepted; active = paired; revoked = we or the
   * friend disconnected (friend's copies may still exist); removed = we removed
   * the friend but kept their stored copies until `purgeAfter`.
   */
  status: text('status', { enum: ['pending', 'active', 'revoked', 'removed'] })
    .notNull()
    .default('pending'),
  /** When the friend's LazyBro/LazyBackup told us it disconnected (ms). */
  remoteDisconnectedAt: integer('remote_disconnected_at', { mode: 'timestamp_ms' }),
  /** Status `removed` only: friend's stored copies are deleted after this (ms). */
  purgeAfter: integer('purge_after', { mode: 'timestamp_ms' }),
  /** Last successful agent ping/work from this peer (soft presence) */
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
  lastActivityAt: integer('last_activity_at', { mode: 'timestamp' }),
  /**
   * Peer-reported status (C3): how much OUR backups use on THEIR disk.
   * `usedBytes` above remains the opposite direction (bytes they store here).
   */
  remoteUsedBytes: integer('remote_used_bytes'),
  remoteQuotaBytes: integer('remote_quota_bytes'),
  /** Truncated last error reported by the peer (per-item failure, not secrets) */
  remoteLastError: text('remote_last_error'),
  remoteLastSyncAt: integer('remote_last_sync_at', { mode: 'timestamp' }),
  remoteAppVersion: text('remote_app_version'),
  remoteReportedAt: integer('remote_reported_at', { mode: 'timestamp' }),
  /** JSON array of optional capabilities reported by the peer's ping (e.g. ["object-check"]). */
  remoteFeatures: text('remote_features'),
  /** Session asked for the friend's object inventory (cleared when a report lands). */
  inventoryRequestedAt: integer('inventory_requested_at', { mode: 'timestamp_ms' }),
  /** When the friend last reported its object inventory for this peer. */
  inventoryReportedAt: integer('inventory_reported_at', { mode: 'timestamp_ms' }),
  /**
   * Set when the friend disconnected or paired again: objects stored before this
   * moment may be gone. Cleared once the friend's object list was compared.
   */
  storedStateUnverifiedSince: integer('stored_state_unverified_since', { mode: 'timestamp_ms' }),
  /**
   * Owner cap on bytes the friend may store here, in bytes. NULL = same as the
   * agreed quota. Effective limit = min(quotaBytes, storeLimitBytes ?? quotaBytes).
   */
  storeLimitBytes: integer('store_limit_bytes'),
  /** Owner switch: 0 pauses new uploads (403); reads and deletes still work. */
  acceptBackups: integer('accept_backups', { mode: 'boolean' }).notNull().default(true),
  /**
   * Stable client id a LazyBro sends on pairing (base64url, 43 chars). Lets a
   * re-pair reuse this row (and its stored namespace) even if the friend's peer id changes.
   */
  remoteClientId: text('remote_client_id'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/**
 * Objects a peer reported holding for us (mailbox inventory). Replaced wholesale
 * on each report; used to find instance-backup archives after recovery.
 */
export const peerInventory = sqliteTable(
  'peer_inventory',
  {
    peerId: text('peer_id')
      .notNull()
      .references(() => peers.id, { onDelete: 'cascade' }),
    objectKey: text('object_key').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** ms since epoch */
    mtime: integer('mtime').notNull(),
    /** ms since epoch of the report that wrote this row */
    reportedAt: integer('reported_at').notNull(),
  },
  (t) => [uniqueIndex('peer_inventory_peer_key_uq').on(t.peerId, t.objectKey)]
);

/**
 * Recall requests: ask a peer holding an object to upload it back (mailbox restore).
 */
export const peerRecalls = sqliteTable('peer_recalls', {
  id: text('id').primaryKey().notNull(),
  peerId: text('peer_id')
    .notNull()
    .references(() => peers.id, { onDelete: 'cascade' }),
  objectKey: text('object_key').notNull(),
  historyId: text('history_id'),
  /** Deduplicated Bro Space packs: expected sha256 (pack id) verified on finalization. */
  expectedSha256: text('expected_sha256'),
  status: text('status', {
    enum: ['pending', 'uploading', 'ready', 'consumed', 'failed', 'expired'],
  })
    .notNull()
    .default('pending'),
  error: text('error'),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  readyAt: integer('ready_at', { mode: 'timestamp' }),
  consumedAt: integer('consumed_at', { mode: 'timestamp' }),
});

/**
 * Mailbox retention deletes: host decides keys, Bro unlinks, host forgets after ACK.
 */
export const peerDeletes = sqliteTable('peer_deletes', {
  id: text('id').primaryKey().notNull(),
  peerId: text('peer_id')
    .notNull()
    .references(() => peers.id, { onDelete: 'cascade' }),
  objectKey: text('object_key').notNull(),
  status: text('status', { enum: ['pending', 'acked'] })
    .notNull()
    .default('pending'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  ackedAt: integer('acked_at', { mode: 'timestamp' }),
});

/**
 * Per-run objects of a deduplicated Bro Space backup (packs, indexes, manifest).
 * A run is delivered only when it is success and every row is acked; mailbox
 * rows are staged and acked on pull receipt, direct uploads are acked on PUT.
 */
export const peerRunObjects = sqliteTable(
  'peer_run_objects',
  {
    historyId: text('history_id')
      .notNull()
      .references(() => backupHistory.id, { onDelete: 'cascade' }),
    peerId: text('peer_id').notNull(),
    objectKey: text('object_key').notNull(),
    acked: integer('acked', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.historyId, t.objectKey] }),
    index('idx_peer_run_objects_peer_key').on(t.peerId, t.objectKey),
  ]
);

/** Age encryption key vault (multiple identities; one active for new encrypts) */
export const ageKeys = sqliteTable('age_keys', {
  id: text('id').primaryKey().notNull(),
  label: text('label').notNull(),
  /** AGE-SECRET-KEY-1… */
  identity: text('identity').notNull(),
  /** age1… public recipient */
  recipient: text('recipient').notNull(),
  status: text('status', { enum: ['active', 'retired', 'compromised'] })
    .notNull()
    .default('active'),
  /** Operator acknowledged offline export */
  exportAcknowledgedAt: integer('export_acknowledged_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/** Extra public recipients included on every encrypt (offline recovery keys) */
export const ageRecoveryRecipients = sqliteTable('age_recovery_recipients', {
  id: text('id').primaryKey().notNull(),
  label: text('label').notNull(),
  recipient: text('recipient').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

/** WebAuthn / passkey credentials for app login */
export const webauthnCredentials = sqliteTable('webauthn_credentials', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  /** Base64URL credential id */
  credentialId: text('credential_id').notNull().unique(),
  /** Base64URL public key */
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  /** JSON array of AuthenticatorTransport */
  transports: text('transports').notNull().default('[]'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
});

/** Outbound pairing invites (one-time) */
export const peerInvites = sqliteTable('peer_invites', {
  id: text('id').primaryKey().notNull(),
  /** Short human-shareable code */
  code: text('code').notNull().unique(),
  /** SHA-256 of invite secret */
  secretHash: text('secret_hash').notNull(),
  quotaBytes: integer('quota_bytes').notNull(),
  /** Our public base URL embedded in the invite for the bro */
  localBaseUrl: text('local_base_url').notNull(),
  /** Display name we want the bro to see */
  label: text('label').notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'cancelled', 'expired'] })
    .notNull()
    .default('pending'),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  peerId: text('peer_id').references(() => peers.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// Relations
export const serversRelations = relations(servers, ({ one, many }) => ({
  backupConfigs: many(backupConfigs, { relationName: 'backupSourceServer' }),
  destinationBackupConfigs: many(backupConfigs, { relationName: 'backupDestinationServer' }),
  sshKey: one(sshKeys, {
    fields: [servers.sshKeyId],
    references: [sshKeys.id],
  }),
}));

export const sshKeysRelations = relations(sshKeys, ({ many }) => ({
  servers: many(servers),
  gitRepos: many(gitRepos),
}));

export const gitReposRelations = relations(gitRepos, ({ one, many }) => ({
  sshKey: one(sshKeys, {
    fields: [gitRepos.sshKeyId],
    references: [sshKeys.id],
  }),
  sourceBackupConfigs: many(backupConfigs, { relationName: 'backupSourceGit' }),
}));

export const s3ProfilesRelations = relations(s3Profiles, ({ many }) => ({
  sourceBackupConfigs: many(backupConfigs, { relationName: 'backupSourceS3' }),
  destinationBackupConfigs: many(backupConfigs, { relationName: 'backupDestinationS3' }),
}));

export const backupConfigsRelations = relations(backupConfigs, ({ one, many }) => ({
  /** Source server when sourceKind === 'server' */
  server: one(servers, {
    fields: [backupConfigs.serverId],
    references: [servers.id],
    relationName: 'backupSourceServer',
  }),
  destinationServer: one(servers, {
    fields: [backupConfigs.destinationServerId],
    references: [servers.id],
    relationName: 'backupDestinationServer',
  }),
  sourceS3Profile: one(s3Profiles, {
    fields: [backupConfigs.sourceS3ProfileId],
    references: [s3Profiles.id],
    relationName: 'backupSourceS3',
  }),
  sourceGitRepo: one(gitRepos, {
    fields: [backupConfigs.sourceGitRepoId],
    references: [gitRepos.id],
    relationName: 'backupSourceGit',
  }),
  destinationS3Profile: one(s3Profiles, {
    fields: [backupConfigs.destinationS3ProfileId],
    references: [s3Profiles.id],
    relationName: 'backupDestinationS3',
  }),
  destinationPeer: one(peers, {
    fields: [backupConfigs.destinationPeerId],
    references: [peers.id],
    relationName: 'backupDestinationPeer',
  }),
  backupHistory: many(backupHistory),
  restoreRuns: many(restoreRuns),
  verifyRuns: many(verifyRuns),
}));

export const peersRelations = relations(peers, ({ many }) => ({
  destinationBackupConfigs: many(backupConfigs, { relationName: 'backupDestinationPeer' }),
  recalls: many(peerRecalls),
  deletes: many(peerDeletes),
}));

export const peerDeletesRelations = relations(peerDeletes, ({ one }) => ({
  peer: one(peers, {
    fields: [peerDeletes.peerId],
    references: [peers.id],
  }),
}));

export const peerRecallsRelations = relations(peerRecalls, ({ one }) => ({
  peer: one(peers, {
    fields: [peerRecalls.peerId],
    references: [peers.id],
  }),
}));

export const backupHistoryRelations = relations(backupHistory, ({ one, many }) => ({
  backupConfig: one(backupConfigs, {
    fields: [backupHistory.configId],
    references: [backupConfigs.id],
  }),
  restoreRuns: many(restoreRuns),
}));

export const restoreRunsRelations = relations(restoreRuns, ({ one }) => ({
  backupConfig: one(backupConfigs, {
    fields: [restoreRuns.configId],
    references: [backupConfigs.id],
  }),
  backupHistory: one(backupHistory, {
    fields: [restoreRuns.historyId],
    references: [backupHistory.id],
  }),
}));

export const verifyRunsRelations = relations(verifyRuns, ({ one }) => ({
  backupConfig: one(backupConfigs, {
    fields: [verifyRuns.configId],
    references: [backupConfigs.id],
  }),
}));

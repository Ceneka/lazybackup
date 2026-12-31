import { db as appDb } from '@/lib/db';
import { backfillRunWarnings } from '@/lib/db/backfill-run-warnings';
import { applySqliteRuntimePragmas, type SqlRunner } from '@/lib/db/pragmas';
import {
  maybeSnapshotBeforeMigration,
  recordSchemaAppVersion,
} from '@/lib/db/pre-migration-snapshot';
import {
  rebuildBackupConfigs,
  recoverInterruptedConfigRebuild,
  type SqlTransaction,
} from '@/lib/db/rebuild-backup-configs';
import { scrubDumpDataFromLogs } from '@/lib/db/scrub-dump-logs';
import { restrictSqliteFilePermissions } from '@/lib/db/sqlite-path';
import { APP_VERSION } from '@/lib/app-version';
import { sql } from 'drizzle-orm';
import { createHash } from 'crypto';

/**
 * Run every migration. Each step checks what is already there, so a start that
 * was killed at any point is finished by the next one. `target` is a test seam.
 */
export async function runMigration(
  target: { database?: typeof appDb; databaseUrl?: string } = {}
) {
  console.log('Running database migrations...');

  const db = target.database ?? appDb;
  const run: SqlRunner = (query) => db.run(query);
  const transaction: SqlTransaction = (fn) =>
    db.transaction((tx) => fn((query) => tx.run(query)));

  try {
    // WAL lets reads continue while a writer (e.g. the instance-export
    // subprocess) holds the database; the busy timeout turns a concurrent
    // writer into a short wait instead of an immediate SQLITE_BUSY throw.
    await applySqliteRuntimePragmas(run, target.databaseUrl);

    // Keep a copy of the last version's database before changing anything.
    await maybeSnapshotBeforeMigration({ run, databaseUrl: target.databaseUrl });
    await recoverInterruptedConfigRebuild(run, transaction);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS backup_configs (
        id text PRIMARY KEY NOT NULL,
        server_id text NOT NULL,
        name text NOT NULL,
        source_path text NOT NULL,
        destination_path text NOT NULL,
        schedule text NOT NULL,
        exclude_patterns text,
        pre_backup_commands text,
        enabled integer DEFAULT true NOT NULL,
        created_at integer DEFAULT (unixepoch()) NOT NULL,
        updated_at integer DEFAULT (unixepoch()) NOT NULL,
        FOREIGN KEY (server_id) REFERENCES servers(id) ON UPDATE no action ON DELETE cascade
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS backup_history (
        id text PRIMARY KEY NOT NULL,
        config_id text NOT NULL,
        start_time integer NOT NULL,
        end_time integer,
        status text NOT NULL,
        file_count integer,
        total_size integer,
        transferred_size integer,
        error_message text,
        log_output text,
        FOREIGN KEY (config_id) REFERENCES backup_configs(id) ON UPDATE no action ON DELETE cascade
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS servers (
        id text PRIMARY KEY NOT NULL,
        name text NOT NULL,
        host text NOT NULL,
        port integer DEFAULT 22 NOT NULL,
        username text NOT NULL,
        auth_type text NOT NULL,
        password text,
        private_key text,
        created_at integer DEFAULT (unixepoch()) NOT NULL,
        updated_at integer DEFAULT (unixepoch()) NOT NULL
      );
    `);

    // Add SSH Keys table
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS ssh_keys (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        private_key_path TEXT,
        public_key_path TEXT,
        private_key_content TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    // Provisional keys (generated from a server/Git form) are swept if unused.
    const sshKeysInfo = await db.run(sql`PRAGMA table_info(ssh_keys)`);
    const sshKeyColumns = sshKeysInfo.rows.map((row: any) => row.name);
    if (!sshKeyColumns.includes('provisional')) {
      await db.run(
        sql`ALTER TABLE ssh_keys ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0`
      );
    }

    // Add Settings table
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS settings (
        id TEXT PRIMARY KEY NOT NULL,
        key TEXT UNIQUE NOT NULL,
        value TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    // Check and add ssh_key_id column to servers table
    const tableInfo = await db.run(sql`PRAGMA table_info(servers)`);
    const columns = tableInfo.rows.map((row: any) => row.name);

    if (!columns.includes('ssh_key_id')) {
      await db.run(sql`ALTER TABLE servers ADD COLUMN ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL`);
    }

    // Check and add system_key_path column to servers table
    if (!columns.includes('system_key_path')) {
      await db.run(sql`ALTER TABLE servers ADD COLUMN system_key_path TEXT`);
    }

    // Check and add versioning columns to backup_configs table
    const backupConfigsInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColumns = backupConfigsInfo.rows.map((row: any) => row.name);

    if (!backupColumns.includes('enable_versioning')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN enable_versioning INTEGER NOT NULL DEFAULT 0`);
    }

    if (!backupColumns.includes('versions_to_keep')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN versions_to_keep INTEGER DEFAULT 5`);
    }

    // Check and add pre_backup_commands column to backup_configs table
    if (!backupColumns.includes('pre_backup_commands')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN pre_backup_commands TEXT`);
    }

    // File retention (dump destinations): age-based cleanup with min keep
    if (!backupColumns.includes('enable_file_retention')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN enable_file_retention INTEGER NOT NULL DEFAULT 0`);
    }

    if (!backupColumns.includes('retention_max_age')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN retention_max_age INTEGER DEFAULT 30`);
    }

    if (!backupColumns.includes('retention_max_age_unit')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN retention_max_age_unit TEXT DEFAULT 'days'`);
    }

    if (!backupColumns.includes('retention_min_keep')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN retention_min_keep INTEGER DEFAULT 5`);
    }

    if (!backupColumns.includes('source_type')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN source_type TEXT NOT NULL DEFAULT 'path'`);
    }

    // From→To endpoints: nullable source server, destination server, kinds.
    // SQLite cannot drop NOT NULL on server_id via ALTER — rebuild the table once.
    const needsEndpointRebuild =
      !backupColumns.includes('source_kind') ||
      !backupColumns.includes('destination_kind') ||
      !backupColumns.includes('destination_server_id') ||
      backupConfigsInfo.rows.some(
        (row: any) => row.name === 'server_id' && row.notnull === 1
      );

    if (needsEndpointRebuild) {
      console.log('Migrating backup_configs for From→To endpoints...');
      const create = sql`
        CREATE TABLE backup_configs_new (
          id text PRIMARY KEY NOT NULL,
          source_kind text NOT NULL DEFAULT 'server',
          server_id text,
          destination_kind text NOT NULL DEFAULT 'local',
          destination_server_id text,
          name text NOT NULL,
          source_type text NOT NULL DEFAULT 'path',
          source_path text NOT NULL,
          destination_path text NOT NULL,
          schedule text NOT NULL,
          exclude_patterns text,
          pre_backup_commands text,
          enabled integer DEFAULT true NOT NULL,
          enable_versioning integer NOT NULL DEFAULT 0,
          versions_to_keep integer DEFAULT 5,
          enable_file_retention integer NOT NULL DEFAULT 0,
          retention_max_age integer DEFAULT 30,
          retention_max_age_unit text DEFAULT 'days',
          retention_min_keep integer DEFAULT 5,
          created_at integer DEFAULT (unixepoch()) NOT NULL,
          updated_at integer DEFAULT (unixepoch()) NOT NULL,
          FOREIGN KEY (server_id) REFERENCES servers(id) ON UPDATE no action ON DELETE cascade,
          FOREIGN KEY (destination_server_id) REFERENCES servers(id) ON UPDATE no action ON DELETE cascade
        );
      `;

      // Read fresh columns in case earlier ALTERs just ran in this same migration pass
      const freshInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
      const cols = new Set(freshInfo.rows.map((row: any) => String(row.name)));

      const selectSourceType = cols.has('source_type') ? 'source_type' : `'path'`;
      const selectPreBackup = cols.has('pre_backup_commands') ? 'pre_backup_commands' : 'NULL';
      const selectVersioning = cols.has('enable_versioning') ? 'enable_versioning' : '0';
      const selectVersionsKeep = cols.has('versions_to_keep') ? 'versions_to_keep' : '5';
      const selectFileRetention = cols.has('enable_file_retention') ? 'enable_file_retention' : '0';
      const selectRetentionAge = cols.has('retention_max_age') ? 'retention_max_age' : '30';
      const selectRetentionUnit = cols.has('retention_max_age_unit') ? 'retention_max_age_unit' : `'days'`;
      const selectRetentionMin = cols.has('retention_min_keep') ? 'retention_min_keep' : '5';
      const selectSourceKind = cols.has('source_kind') ? 'source_kind' : `'server'`;
      const selectDestKind = cols.has('destination_kind') ? 'destination_kind' : `'local'`;
      const selectDestServer = cols.has('destination_server_id') ? 'destination_server_id' : 'NULL';

      const copy = sql.raw(`
        INSERT INTO backup_configs_new (
          id, source_kind, server_id, destination_kind, destination_server_id,
          name, source_type, source_path, destination_path, schedule,
          exclude_patterns, pre_backup_commands, enabled,
          enable_versioning, versions_to_keep,
          enable_file_retention, retention_max_age, retention_max_age_unit, retention_min_keep,
          created_at, updated_at
        )
        SELECT
          id,
          COALESCE(${selectSourceKind}, 'server'),
          server_id,
          COALESCE(${selectDestKind}, 'local'),
          ${selectDestServer},
          name,
          COALESCE(${selectSourceType}, 'path'),
          source_path,
          destination_path,
          schedule,
          exclude_patterns,
          ${selectPreBackup},
          enabled,
          ${selectVersioning},
          ${selectVersionsKeep},
          ${selectFileRetention},
          ${selectRetentionAge},
          ${selectRetentionUnit},
          ${selectRetentionMin},
          created_at,
          updated_at
        FROM backup_configs;
      `);

      await rebuildBackupConfigs(run, transaction, { create, copy });
    }

    // Database dump source columns (after any rebuild so they are not dropped)
    const backupConfigsAfter = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsAfter = backupConfigsAfter.rows.map((row: any) => row.name);

    if (!backupColsAfter.includes('db_engine')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_engine TEXT`);
    }
    if (!backupColsAfter.includes('db_client')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_client TEXT`);
    }
    if (!backupColsAfter.includes('db_container')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_container TEXT`);
    }
    if (!backupColsAfter.includes('db_host')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_host TEXT`);
    }
    if (!backupColsAfter.includes('db_port')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_port INTEGER`);
    }
    if (!backupColsAfter.includes('db_user')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_user TEXT`);
    }
    if (!backupColsAfter.includes('db_password')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN db_password TEXT`);
    }

    const backupHistoryInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    const historyColumns = backupHistoryInfo.rows.map((row: any) => row.name);

    if (!historyColumns.includes('artifact_path')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_path TEXT`);
    }
    if (!historyColumns.includes('artifact_sha256')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_sha256 TEXT`);
    }
    // Skip unchanged uploads (non-versioned Bro/S3): plaintext hash + provenance.
    if (!historyColumns.includes('source_sha256')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN source_sha256 TEXT`);
    }
    if (!historyColumns.includes('upload_skipped')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN upload_skipped INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!historyColumns.includes('artifact_uploaded_at')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_uploaded_at INTEGER`);
    }
    if (!historyColumns.includes('mailbox_pending')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN mailbox_pending INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!historyColumns.includes('artifact_removed')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN artifact_removed INTEGER NOT NULL DEFAULT 0`
      );
    }
    // bro-lifecycle: reason for artifactRemoved (retention vs non-versioned overwrite)
    if (!historyColumns.includes('artifact_removed_reason')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_removed_reason TEXT`);
    }

    // S3-compatible profiles + backup_configs FKs
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS s3_profiles (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        region TEXT NOT NULL DEFAULT 'us-east-1',
        bucket TEXT NOT NULL,
        access_key_id TEXT NOT NULL,
        secret_access_key TEXT NOT NULL,
        force_path_style INTEGER NOT NULL DEFAULT 1,
        allow_private_endpoint INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    const s3ProfileInfo = await db.run(sql`PRAGMA table_info(s3_profiles)`);
    if (!s3ProfileInfo.rows.some((row: any) => row.name === 'allow_private_endpoint')) {
      await db.run(
        sql`ALTER TABLE s3_profiles ADD COLUMN allow_private_endpoint INTEGER NOT NULL DEFAULT 0`
      );
    }

    const backupConfigsS3 = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsS3 = backupConfigsS3.rows.map((row: any) => row.name);

    if (!backupColsS3.includes('source_s3_profile_id')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN source_s3_profile_id TEXT REFERENCES s3_profiles(id) ON DELETE CASCADE`
      );
    }
    if (!backupColsS3.includes('destination_s3_profile_id')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN destination_s3_profile_id TEXT REFERENCES s3_profiles(id) ON DELETE CASCADE`
      );
    }

    const backupConfigsValidation = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsValidation = backupConfigsValidation.rows.map((row: any) => row.name);
    if (!backupColsValidation.includes('last_validated_at')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN last_validated_at INTEGER`);
    }
    if (!backupColsValidation.includes('last_validation_ok')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN last_validation_ok INTEGER`);
    }
    if (!backupColsValidation.includes('last_validation_checks')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN last_validation_checks TEXT`);
    }

    const backupConfigsEnc = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsEnc = backupConfigsEnc.rows.map((row: any) => row.name);
    if (!backupColsEnc.includes('enable_encryption')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN enable_encryption INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!backupColsEnc.includes('delete_extraneous')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN delete_extraneous INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!backupColsEnc.includes('destination_peer_id')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN destination_peer_id TEXT`);
    }

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS git_repos (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);

    const backupColsGit = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupGitNames = backupColsGit.rows.map((row: any) => row.name);
    if (!backupGitNames.includes('source_git_repo_id')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN source_git_repo_id TEXT REFERENCES git_repos(id) ON DELETE CASCADE`
      );
    }

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peers (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        remote_base_url TEXT NOT NULL,
        remote_peer_id TEXT,
        outbound_token TEXT,
        inbound_token_hash TEXT NOT NULL,
        inbound_token_prefix TEXT NOT NULL,
        quota_bytes INTEGER NOT NULL,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        last_activity_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_invites (
        id TEXT PRIMARY KEY NOT NULL,
        code TEXT NOT NULL UNIQUE,
        secret_hash TEXT NOT NULL,
        quota_bytes INTEGER NOT NULL,
        local_base_url TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at INTEGER NOT NULL,
        peer_id TEXT REFERENCES peers(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        token_prefix TEXT NOT NULL,
        permissions TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_used_at INTEGER,
        revoked_at INTEGER
      );
    `);

    const apiTokensInfo = await db.run(sql`PRAGMA table_info(api_tokens)`);
    const apiTokenColumns = apiTokensInfo.rows.map((row: any) => row.name);
    if (!apiTokenColumns.includes('permissions')) {
      await db.run(
        sql`ALTER TABLE api_tokens ADD COLUMN permissions TEXT NOT NULL DEFAULT '[]'`
      );
    }

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY NOT NULL,
        token_id TEXT REFERENCES api_tokens(id) ON DELETE SET NULL,
        token_name TEXT,
        action TEXT NOT NULL,
        detail TEXT,
        ok INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS age_keys (
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        identity TEXT NOT NULL,
        recipient TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        export_acknowledged_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS age_recovery_recipients (
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        recipient TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS webauthn_credentials (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        credential_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_used_at INTEGER
      );
    `);

    const backupConfigsInstance = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsInstance = backupConfigsInstance.rows.map((row: any) => row.name);
    if (!backupColsInstance.includes('instance_backup_passphrase')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN instance_backup_passphrase TEXT`);
    }

    // Bro Space mailbox: transport, last_seen_at, peer_recalls
    const peersInfo = await db.run(sql`PRAGMA table_info(peers)`);
    const peerCols = peersInfo.rows.map((row: any) => row.name as string);
    if (!peerCols.includes('transport')) {
      await db.run(
        sql`ALTER TABLE peers ADD COLUMN transport TEXT NOT NULL DEFAULT 'direct'`
      );
      // Existing pairs keep live PUT; new pairs default to mailbox in app code
    }
    if (!peerCols.includes('last_seen_at')) {
      await db.run(sql`ALTER TABLE peers ADD COLUMN last_seen_at INTEGER`);
    }

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_recalls (
        id TEXT PRIMARY KEY NOT NULL,
        peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        object_key TEXT NOT NULL,
        history_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        ready_at INTEGER,
        consumed_at INTEGER
      );
    `);
    // Deduplicated Bro Space recalls: expected sha256 per object (pack id)
    // instead of the history artifact digest, since one run recalls many packs.
    const recallColsInfo = await db.run(sql`PRAGMA table_info(peer_recalls)`);
    const recallCols = recallColsInfo.rows.map((row: any) => row.name as string);
    if (!recallCols.includes('expected_sha256')) {
      await db.run(sql`ALTER TABLE peer_recalls ADD COLUMN expected_sha256 TEXT`);
    }

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_deletes (
        id TEXT PRIMARY KEY NOT NULL,
        peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        object_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        acked_at INTEGER
      );
    `);

    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_inventory (
        peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        object_key TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        reported_at INTEGER NOT NULL
      );
    `);
    // Deduplicated Bro Space runs: one row per staged/uploaded object so a run
    // counts as delivered only after every pack/index/manifest is ACKed.
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_run_objects (
        history_id TEXT NOT NULL REFERENCES backup_history(id) ON DELETE CASCADE,
        peer_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(history_id, object_key)
      );
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_peer_run_objects_peer_key
        ON peer_run_objects(peer_id, object_key)
    `);
    await db.run(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS peer_inventory_peer_key_uq
        ON peer_inventory(peer_id, object_key)
    `);

    // Bro Space peer status report (C3): peer-reported usage + last delivery error.
    const peerReportInfo = await db.run(sql`PRAGMA table_info(peers)`);
    const peerReportCols = peerReportInfo.rows.map((row: any) => row.name as string);
    const peerReportColumns: Array<[string, string]> = [
      ['remote_used_bytes', 'INTEGER'],
      ['remote_quota_bytes', 'INTEGER'],
      ['remote_last_error', 'TEXT'],
      ['remote_last_sync_at', 'INTEGER'],
      ['remote_app_version', 'TEXT'],
      ['remote_reported_at', 'INTEGER'],
      // Recovery kit: inbound token plaintext + legacy-pair token rotation.
      ['inbound_token', 'TEXT'],
      ['pending_inbound_token', 'TEXT'],
      ['pending_inbound_token_hash', 'TEXT'],
      ['remote_disconnected_at', 'INTEGER'],
      ['purge_after', 'INTEGER'],
      // Mailbox inventory: session request + friend's last report time (ms).
      ['inventory_requested_at', 'INTEGER'],
      ['inventory_reported_at', 'INTEGER'],
      // LazyBro owner controls: store cap, accept switch, stable client id.
      ['store_limit_bytes', 'INTEGER'],
      ['accept_backups', 'INTEGER NOT NULL DEFAULT 1'],
      ['remote_client_id', 'TEXT'],
      // Optional capabilities reported in the peer's status ping (JSON array).
      ['remote_features', 'TEXT'],
      // Disconnect/re-pair time until the friend's object list was compared (ms).
      ['stored_state_unverified_since', 'INTEGER'],
    ];
    for (const [name, type] of peerReportColumns) {
      if (!peerReportCols.includes(name)) {
        await db.run(sql.raw(`ALTER TABLE peers ADD COLUMN ${name} ${type}`));
      }
    }

    // The LazyBro client id is a secret: rows keep only sha256(clientId) as hex.
    // Earlier builds stored the raw 43-char base64url value; hash those in place.
    // A hex digest is 64 chars, so re-running never hashes a value twice.
    const plainClientIds = await db.run(
      sql`SELECT id, remote_client_id AS clientId FROM peers WHERE length(remote_client_id) = 43`
    );
    for (const row of plainClientIds.rows) {
      const id = String(row.id);
      const hashed = createHash('sha256').update(String(row.clientId)).digest('hex');
      await db.run(sql`UPDATE peers SET remote_client_id = ${hashed} WHERE id = ${id}`);
    }

    // Migrate legacy settings ageIdentity/ageRecipient → age_keys vault
    const legacyIdentity = await db.run(
      sql`SELECT id, value FROM settings WHERE key = 'ageIdentity' LIMIT 1`
    );
    const legacyRecipient = await db.run(
      sql`SELECT id, value FROM settings WHERE key = 'ageRecipient' LIMIT 1`
    );
    const identityVal = legacyIdentity.rows[0]?.value as string | undefined;
    const recipientVal = legacyRecipient.rows[0]?.value as string | undefined;
    if (identityVal?.trim() && recipientVal?.trim()) {
      const existingKeys = await db.run(sql`SELECT COUNT(*) AS c FROM age_keys`);
      const count = Number(existingKeys.rows[0]?.c ?? 0);
      if (count === 0) {
        const { nanoid } = await import('nanoid');
        const id = nanoid();
        await db.run(sql`
          INSERT INTO age_keys (id, label, identity, recipient, status, created_at, updated_at)
          VALUES (
            ${id},
            'Migrated key',
            ${identityVal.trim()},
            ${recipientVal.trim()},
            'active',
            unixepoch(),
            unixepoch()
          )
        `);
      }
      await db.run(sql`DELETE FROM settings WHERE key IN ('ageIdentity', 'ageRecipient')`);
    }

    // --- restore-core wave 2: run-start config snapshot + retention reason ---
    const backupHistoryRestoreCore = await db.run(sql`PRAGMA table_info(backup_history)`);
    const historyRestoreCoreColumns = backupHistoryRestoreCore.rows.map(
      (row: any) => row.name
    );
    if (!historyRestoreCoreColumns.includes('config_snapshot')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN config_snapshot TEXT`);
    }
    if (!historyRestoreCoreColumns.includes('artifact_removed_reason')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN artifact_removed_reason TEXT`
      );
    }
    // fix-db: Bro Space delivery failure reason (surfaced as deliveryError).
    if (!historyRestoreCoreColumns.includes('delivery_error')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN delivery_error TEXT`);
    }

    // --- s2s-transfer-mode: how a server→server run moved bytes + why ---
    if (!historyRestoreCoreColumns.includes('transfer_mode')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN transfer_mode TEXT`);
    }
    if (!historyRestoreCoreColumns.includes('transfer_mode_reason')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN transfer_mode_reason TEXT`);
    }

    // --- gfs-retention: smart daily/weekly/monthly version retention ---
    // New independent block (own PR): existing rows stay on count mode, so
    // behavior is unchanged until someone opts into smart retention.
    const backupConfigsGfs = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupColsGfs = backupConfigsGfs.rows.map((row: any) => row.name as string);
    if (!backupColsGfs.includes('version_retention_mode')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN version_retention_mode TEXT NOT NULL DEFAULT 'count'`
      );
    }
    if (!backupColsGfs.includes('gfs_keep_daily')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN gfs_keep_daily INTEGER`);
    }
    if (!backupColsGfs.includes('gfs_keep_weekly')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN gfs_keep_weekly INTEGER`);
    }
    if (!backupColsGfs.includes('gfs_keep_monthly')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN gfs_keep_monthly INTEGER`);
    }

    // --- fix-db: hot-path indexes for history / dashboard / peers ---
    // /api/history (config + start_time), dashboard/status (start_time/status),
    // and GET /api/peers (mailbox_pending) previously full-scanned the table,
    // including log_output pages. All idempotent; SQLite keeps existing indexes.
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_backup_history_config_start
        ON backup_history(config_id, start_time)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_backup_history_start
        ON backup_history(start_time)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_backup_history_mailbox_pending
        ON backup_history(mailbox_pending)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_backup_history_status_start
        ON backup_history(status, start_time)
    `);
    // Bro Space retention / recall lookups filter (peer, object, status) and
    // (peer, status); without these each sync walks the whole queue tables.
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_peer_deletes_peer_key_status
        ON peer_deletes(peer_id, object_key, status)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_peer_recalls_peer_status
        ON peer_recalls(peer_id, status)
    `);

    // --- bandwidth-limit: optional per-backup transfer cap (KiB/s, NULL = unlimited) ---
    // Kept at the end of the column migrations so parallel branches can add
    // their own blocks above without conflicting with this one.
    const backupBandwidthInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const backupBandwidthColumns = backupBandwidthInfo.rows.map((row: any) => row.name);
    if (!backupBandwidthColumns.includes('bandwidth_limit_kbps')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN bandwidth_limit_kbps INTEGER`);
    }

    // --- linked-copies: "Also copy to…" backups reference their parent ---
    // A copy reads the parent's output instead of a source of its own. The
    // self-reference cascades so deleting a parent removes its copies (the
    // DELETE route also removes them explicitly for FK-off connections).
    const linkedCopyInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const linkedCopyColumns = linkedCopyInfo.rows.map((row: any) => row.name);
    if (!linkedCopyColumns.includes('copy_of_config_id')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN copy_of_config_id TEXT REFERENCES backup_configs(id) ON DELETE CASCADE`
      );
    }

    // --- run-control: optional per-backup wall-clock limit (minutes, NULL = none) ---
    // A timer aborts the run (and its child processes) with a clear reason, so
    // a blackholed transfer cannot keep a backup "running" forever.
    const runTimeoutInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const runTimeoutColumns = runTimeoutInfo.rows.map((row: any) => row.name);
    if (!runTimeoutColumns.includes('run_timeout_minutes')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN run_timeout_minutes INTEGER`);
    }

    // --- lifecycle-commands: optional post-backup / on-failure hooks ---
    // Same execution host and skip rule as pre-backup commands. Post-backup
    // hooks never fail a run that already landed; on-failure hooks only add
    // context to a failed run (and are skipped for a user cancel).
    const lifecycleCommandInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const lifecycleCommandColumns = lifecycleCommandInfo.rows.map((row: any) => row.name);
    if (!lifecycleCommandColumns.includes('post_backup_commands')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN post_backup_commands TEXT`);
    }
    if (!lifecycleCommandColumns.includes('on_failure_commands')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN on_failure_commands TEXT`);
    }
    // --- restore-records: every restore attempt leaves an auditable row ---
    // Written `running` at start and finished in `finally` (route/MCP), so a
    // crash leaves rows for the startup sweep to fail. history_id is nullable
    // (the run can be deleted while the restore record stays); config_id
    // cascades with the backup config.
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS restore_runs (
        id text PRIMARY KEY NOT NULL,
        history_id text REFERENCES backup_history(id) ON DELETE SET NULL,
        config_id text NOT NULL REFERENCES backup_configs(id) ON DELETE CASCADE,
        source_type text NOT NULL,
        target_summary text,
        start_time integer NOT NULL,
        end_time integer,
        status text NOT NULL,
        error_message text,
        log_output text,
        triggered_by text
      )
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_restore_runs_config_start
        ON restore_runs(config_id, start_time)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_restore_runs_history_start
        ON restore_runs(history_id, start_time)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_restore_runs_status_start
        ON restore_runs(status, start_time)
    `);

    // --- run-retry-state: defer failure alerts while scheduled retries run ---
    // Failed scheduled rows carry their retry lifecycle so the UI can show a
    // "retrying" warning and startup can resolve chains orphaned by a restart.
    const retryStateInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    const retryStateColumns = retryStateInfo.rows.map((row: any) => row.name);
    if (!retryStateColumns.includes('retry_state')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN retry_state TEXT`);
    }
    if (!retryStateColumns.includes('retry_at')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN retry_at INTEGER`);
    }
    if (!retryStateColumns.includes('recovered_by_history_id')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN recovered_by_history_id TEXT`
      );
    }
    if (!retryStateColumns.includes('retry_attempt')) {
      await db.run(
        sql`ALTER TABLE backup_history ADD COLUMN retry_attempt INTEGER`
      );
    }
    // Version folder allocated by the run, so retention can recognise folders
    // left by failed or interrupted runs. Older rows stay NULL (unknown).
    if (!retryStateColumns.includes('version_path')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN version_path TEXT`);
    }

    // --- dedup: content-defined chunk deduplication at the destination ---
    // Destination-side flag; peer and instance destinations are rejected by
    // the config schema. Idempotent like the other column migrations.
    const dedupInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const dedupColumns = dedupInfo.rows.map((row: any) => row.name);
    if (!dedupColumns.includes('enable_dedup')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN enable_dedup INTEGER NOT NULL DEFAULT 0`
      );
    }

    // --- backup fidelity: optional metadata preservation for plain path trees ---
    const preserveInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const preserveColumns = preserveInfo.rows.map((row: any) => row.name);
    if (!preserveColumns.includes('preserve_metadata')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN preserve_metadata INTEGER NOT NULL DEFAULT 0`
      );
    }

    // --- remote-destination-storage: per-run artifact bytes at the destination ---
    // Lets server/S3/peer storage summaries come from history instead of a walk.
    const artifactSizeInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    const artifactSizeColumns = artifactSizeInfo.rows.map((row: any) => row.name);
    if (!artifactSizeColumns.includes('artifact_size')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_size INTEGER`);
    }

    // --- dedup-trust-loop: verification/repair jobs + per-run damage marker ---
    // `verify_runs` records every scheduled/manual check and repair. `waiting`
    // is reserved for Bro Space object checks (survives restarts). The
    // `artifact_damage` JSON on backup_history marks runs whose manifest is not
    // restorable as the store stands; verify/repair jobs keep it in sync.
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS verify_runs (
        id text PRIMARY KEY NOT NULL,
        config_id text NOT NULL REFERENCES backup_configs(id) ON DELETE CASCADE,
        kind text NOT NULL,
        read_data integer NOT NULL DEFAULT 0,
        start_time integer NOT NULL,
        end_time integer,
        status text NOT NULL,
        result text,
        error_message text,
        log_output text,
        triggered_by text
      )
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_verify_runs_config_start
        ON verify_runs(config_id, start_time)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_verify_runs_status_start
        ON verify_runs(status, start_time)
    `);
    // --- failure alerts not delivered yet (resent by the alert checker) ---
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS alert_outbox (
        id text PRIMARY KEY NOT NULL,
        payload text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        last_error text,
        created_at integer NOT NULL,
        next_attempt_at integer NOT NULL
      )
    `);
    // --- restore tests: scheduled verification + disposable restore targets ---
    const restoreTestInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    const restoreTestColumns = restoreTestInfo.rows.map((row: any) => row.name);
    if (!restoreTestColumns.includes('restore_test_interval_days')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN restore_test_interval_days INTEGER`
      );
    }
    if (!restoreTestColumns.includes('restore_test_image')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN restore_test_image TEXT`
      );
    }
    if (!restoreTestColumns.includes('success_ping_url')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN success_ping_url TEXT`
      );
    }
    // --- notification channels (extra webhook/email targets) ---
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS notification_channels (
        id text PRIMARY KEY NOT NULL,
        name text NOT NULL,
        type text NOT NULL,
        enabled integer NOT NULL DEFAULT 1,
        config text NOT NULL,
        events text NOT NULL,
        last_error text,
        last_sent_at integer,
        created_at integer NOT NULL DEFAULT (unixepoch()),
        updated_at integer NOT NULL DEFAULT (unixepoch())
      )
    `);
    const verifyDamageInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    const verifyDamageColumns = verifyDamageInfo.rows.map((row: any) => row.name);
    if (!verifyDamageColumns.includes('artifact_damage')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN artifact_damage TEXT`);
    }

    // --- empty-source guard: opt-out flag + whether each run's source had files ---
    const emptySourceInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    if (!emptySourceInfo.rows.some((row: any) => row.name === 'allow_empty_source')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN allow_empty_source INTEGER NOT NULL DEFAULT 0`
      );
    }
    const includePathsInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    if (!includePathsInfo.rows.some((row: any) => row.name === 'include_paths')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN include_paths TEXT`);
    }
    const sourceFilesInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    if (!sourceFilesInfo.rows.some((row: any) => row.name === 'source_has_files')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN source_has_files INTEGER`);
    }
    if (!sourceFilesInfo.rows.some((row: any) => row.name === 'has_warnings')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN has_warnings INTEGER`);
    }

    // Bro Space verify checks: the friend confirms/reads each live object from
    // its own disk (Part D). Pending rows are served on work polls; completing
    // the last one finishes the waiting verify run.
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS peer_checks (
        id text PRIMARY KEY NOT NULL,
        peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        verify_run_id text NOT NULL REFERENCES verify_runs(id) ON DELETE CASCADE,
        object_key text NOT NULL,
        expect_size integer NOT NULL,
        expect_sha256 text NOT NULL,
        hash integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'pending',
        "exists" integer,
        size integer,
        sha256 text,
        error text,
        created_at integer NOT NULL DEFAULT (unixepoch()),
        updated_at integer NOT NULL DEFAULT (unixepoch())
      )
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_peer_checks_peer_status
        ON peer_checks(peer_id, status)
    `);
    await db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_peer_checks_run_status
        ON peer_checks(verify_run_id, status)
    `);

    // --- stop containers during the backup: configured names + crash record ---
    const stopContainersInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    if (!stopContainersInfo.rows.some((row: any) => row.name === 'stop_containers')) {
      await db.run(sql`ALTER TABLE backup_configs ADD COLUMN stop_containers TEXT`);
    }
    const stopVolumeInfo = await db.run(sql`PRAGMA table_info(backup_configs)`);
    if (!stopVolumeInfo.rows.some((row: any) => row.name === 'stop_volume_containers')) {
      await db.run(
        sql`ALTER TABLE backup_configs ADD COLUMN stop_volume_containers INTEGER NOT NULL DEFAULT 0`
      );
    }
    const stoppedContainersInfo = await db.run(sql`PRAGMA table_info(backup_history)`);
    if (!stoppedContainersInfo.rows.some((row: any) => row.name === 'stopped_containers')) {
      await db.run(sql`ALTER TABLE backup_history ADD COLUMN stopped_containers TEXT`);
    }

    await scrubDumpDataFromLogs(run);
    // After the scrub: dump data is not a log line.
    await backfillRunWarnings(run);

    // Record the version that completed this migration pass. A failed or
    // interrupted migration keeps the old marker, so the next boot snapshots
    // again before retrying.
    await recordSchemaAppVersion(run, APP_VERSION);

    // DB holds SSH/S3/DB credentials and tokens; keep it owner-only.
    await restrictSqliteFilePermissions(target.databaseUrl);

    console.log('Migration completed successfully');
  } catch (error) {
    console.error('Migration failed:', error);
    throw error;
  }
}

// Run the migration if this script is executed directly
if (require.main === module) {
  runMigration()
    .then(() => {
      console.log('Migration completed');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Migration failed:', error);
      process.exit(1);
    });
} 

# MCP and API tokens

Connect Cursor, Claude, VS Code, or other MCP clients to this instance:

1. **Lock the instance** with an app password or passkey. Tokens cannot be minted on an unprotected instance.
2. Open **Settings → API & MCP**, create a token, and copy it immediately (shown once). Creating a token requires a fresh step-up — your **current password** or a **passkey check**.
3. Use **Add to Cursor** / **Add to VS Code**, or copy `mcp.json` / Claude config / Claude Code CLI.

Example `mcp.json` (replace host and token):

```json
{
  "mcpServers": {
    "lazybackup": {
      "url": "https://your-host/mcp",
      "headers": {
        "Authorization": "Bearer lb_…"
      }
    }
  }
}
```

Tokens can manage backups, servers, S3 profiles, Git repositories and SSH keys. **Remote shell** (`exec_command` / `POST /api/servers/:id/exec`), **setting or changing backup commands** (`preBackupCommands`, `postBackupCommands`, `onFailureCommands`), **allowing a private (LAN) S3 endpoint** (`allowPrivateEndpoint` on an S3 profile or `POST /api/s3-profiles/test`), **backing up a local path outside `BACKUP_STORAGE_PATH`**, and **retargeted restores** require the opt-in **Allow remote command execution** permission (browser sessions always have it). A Bearer token without it may only restore a run onto its original target (same path, database, volume, and host). Prefer HTTPS or a trusted LAN. Revoke tokens anytime from the same Settings tab. Destructive MCP tools (`delete_*`, `restore_history`, `exec_command`) require `confirm: true`. `cancel_run` and `cancel_restore` (write permission) stop a backup or restore that is active in this process; a backup ends failed with `Cancelled by user` and does not fire the failure webhook, while a cancelled restore ends failed with `Cancelled by user` and notes that the target may be partially modified. `restore_history` waits for the restore by default; pass `wait: false` to start it asynchronously and get `{ restoreId, status: "running" }` (follow with `GET /api/restores/:id`). Database restores also accept `databaseTarget` (`client`, `container`, `host`, `port`, `user`, `password`; leave the password out to use the saved one; changing host/client/container/user is a retarget) and `createDatabase: true` to create a missing target database after the dump passed its checks; roles and grants are not in the dump. `verify_backup` starts a verification job and waits by default; pass `wait: false` to get `{ verifyId, status: "running" }` and follow `get_verification` / `GET /api/verifications/:id`. `repair_backup` is a write tool (requires `confirm: true`; waits by default, `wait: false` returns `{ verifyId, status: "running" }`). `test_restore` runs a restore test of the latest successful run (or `historyId`) into a disposable target and waits by default; pass `wait: false` to get `{ verifyId, status: "running" }` and follow `get_verification`. It is a write tool (not available to read-only tokens) because it runs containers/shells, and setting `restoreTestImage` on create/update also requires `remote_exec`. Read-only tokens do not see the mutating tools including `cancel_restore`, `repair_backup` and `test_restore`.

Why local paths: `sourceKind=local` outside the backup storage root reads this host's own filesystem (the instance SQLite database, `~/.ssh`, application secrets), and the resulting artifact can be downloaded. The same applies to a local SQLite database file. Local destinations are likewise validated at save time: they must be under `BACKUP_STORAGE_PATH` unless `ALLOW_ARBITRARY_LOCAL_PATHS=true`.

An **authorize_keys** token may add/remove its own OpenSSH public key in a server's
`~/.ssh/authorized_keys` (`POST|DELETE /api/servers/:id/authorize-key`). It can be combined with
`read_only` and is implied by `remote_exec`; treat it as **shell-level access** to that server.
Each call is audited with the key fingerprint.

A **read_only** token can list/inspect, run `validate_backup`, preview a retention policy (`preview_retention` / `GET /api/backups/:id/retention-preview` — read-only, it lists the destination but deletes nothing), run a **quick** deduplicated-store verification (`verify_backup` with `readData: false` / `POST /api/backups/:id/verify`), read verification runs (`get_verification` / `GET /api/backups/:id/verify` / `GET /api/verifications/:id`), and test endpoints that are already stored (by id). Deep verification (`readData: true`) is refused with 403 for `read_only` tokens because it reads every pack and can cost egress; so is `repair_backup` / `POST /api/backups/:id/repair`. A read_only token cannot create/run/delete backups, cannot download backup artifacts (`GET /api/history/[id]/download` returns 403 — contents are data, not monitoring), cannot browse or download individual backup files (`GET /api/history/[id]/files*` returns 403 and `list_backup_files` is hidden), and cannot call ad-hoc probe endpoints that accept a caller-supplied host or URL (`POST /api/servers/test`, `/api/s3-profiles/test`, `/api/git-repos/test`, `/api/backups/database/test`, `/api/backups/database/list`, MCP `test_database`, `list_databases`) — those would otherwise be usable for SSRF / port scanning. Registering a new passkey also requires a fresh password/passkey check.

Write tokens can browse a path/volume run's files with `list_backup_files`
(`historyId`, optional `path`, `search`, `cursor`, `limit`; returns the same
ready/indexing/waiting states as the REST route) and pass `includePaths` to
`restore_history` for a selective restore. See
[Browse files and selective restore](./selective-restore.md).

`get_history` and `get_restore` return the **end** of the log, where errors are.
Pass `logOffset` / `logLimit` to read the rest (`logStart` and `logTotalChars`
tell you where you are). `update_backup`, `update_server`, `update_s3_profile`
and `update_git_repo` only change the fields you send. `get_backup_schema`
returns every field `create_backup` accepts. New backups keep versions by default:
omitted `enableVersioning` is `true` unless `enableFileRetention` or
`deleteExtraneous` is `true` (Bro Space peer destinations default to `true`), and
omitted `versionsToKeep` is `7`; `update_backup` keeps stored values when omitted.

## Tools

This table is generated from the code. The REST equivalent of each tool is in the
[API reference](./api-reference.md).

<!-- mcp-tools:start -->
| Tool | Access | What it does |
|------|--------|--------------|
| `cancel_restore` | write | Stop a running restore. |
| `cancel_run` | write | Stop a running backup or linked copy. |
| `cancel_verification` | write | Cancel a running or waiting verification/repair/restore-test job by id (same as POST /api/verifications/:id/cancel). |
| `convert_server_to_key` | write | Generate an SSH key in the vault, install it on a password-only server with the saved password, verify key login, and switch the server to key authentication. |
| `create_backup` | write | Create a backup configuration. |
| `create_backups` | write | Create one ordinary backup configuration per selected Docker volume or database (PostgreSQL, MySQL or MariaDB; not SQLite) in a single request (1–100 items). |
| `create_git_repo` | write | Create a Git repository connection for git_repo source backups. |
| `create_s3_profile` | write | Create an S3-compatible storage profile. |
| `create_server` | write | Create an SSH server. |
| `delete_backup` | write | Delete a backup configuration. |
| `delete_git_repo` | write | Delete a Git repository connection. |
| `delete_history` | write | Delete one backup history entry (queues peer deletes and drops archive caches). |
| `delete_s3_profile` | write | Delete an S3 profile. |
| `delete_server` | write | Delete a server. Requires confirm=true. |
| `delete_ssh_key` | write | Delete a stored SSH key. |
| `exec_command` | remote_exec | Run a shell command over SSH on a configured server. |
| `find_server` | read | Fuzzy-match configured SSH servers by name, host, or id. |
| `generate_ssh_key` | write | Generate an Ed25519 SSH key pair in the vault and return its id, publicKey and a paste-on-host authorized_keys install command (private key material is never returned). |
| `get_backup` | read | Get one backup configuration by id. |
| `get_backup_schema` | read | Return the JSON Schema for the create_backup / update_backup body (every field, enum, default and range). |
| `get_backup_storage` | read | Summarize files stored at one backup destination (same payload as GET /api/backups/:id/storage; cached, refresh=true re-measures once the cache is 60 s old). |
| `get_container_db_hints` | read | Inspect a container and infer Postgres/MySQL/MariaDB engine, user, password, database from env. |
| `get_dashboard` | read | Counts of servers/backups and recent history. |
| `get_git_repo` | read | Get one Git repository by id with backups using it. |
| `get_history` | read | Get one history entry with its log. |
| `get_history_stats` | read | Backup history counts, success rate, average size, latest successful run and optional 10-run chart data (same payload as GET /api/history/stats). |
| `get_notification_channels` | read | List extra notification channels (webhook and email). |
| `get_restore` | read | Get one restore attempt including its log. |
| `get_s3_profile` | read | Get one S3 storage profile by id (secrets redacted, access key masked) with backups using it. |
| `get_settings` | read | Get instance settings as key/value pairs. |
| `get_ssh_key` | read | Get one stored SSH key by id with usage (private key material is never returned). |
| `get_ssh_key_install_command` | read | Derive the public key for a stored SSH key and return a paste-on-host authorized_keys install command (private key is never returned). |
| `get_status` | read | Safety posture checks (auth, encryption keys, alert channel, one restore point, same-machine copies, instance backup placement, restore proof per backup, latest failed runs including linked copies, overdue schedules). |
| `get_storage` | read | Local backup storage totals and free space (cached), plus allowedLocalRoots (the folders a local destinationPath must be under) and inContainer (whether local paths are inside the LazyBackup container). |
| `get_verification` | read | Read-only: get one verification or repair run by verifyId, including its log, parsed result and live progress while running. |
| `import_stored_runs` | write | Write tool: import backups found by scan_stored_runs as successful history rows. |
| `list_backup_files` | write | List or search the files inside a successful path or docker_volume backup run (artifact contents are data, so tokens with read_only do not see or call this tool). |
| `list_backups` | read | List all backup configurations with endpoints. |
| `list_databases` | write | List databases on the server (PostgreSQL, MySQL or MariaDB) via native client or docker exec without saving a backup. |
| `list_docker_containers` | read | List running Docker containers on a server, or on this LazyBackup host when serverId is omitted. |
| `list_docker_volumes` | read | List named Docker volumes on a server over SSH, or on this LazyBackup host when serverId is omitted. |
| `list_git_repos` | read | List configured Git repositories (source backups use sourceKind=git, sourceType=git_repo, sourceGitRepoId). |
| `list_history` | read | List recent backup history entries (log output truncated). |
| `list_restore_tests` | read | List recent restore tests of a backup, with the last successful one. |
| `list_restores` | read | List restore attempts newest first (same payload as GET /api/restores). |
| `list_s3_profiles` | read | List S3-compatible storage profiles (secrets redacted). |
| `list_servers` | read | List SSH servers (secrets redacted). |
| `list_ssh_keys` | read | List stored SSH keys with usage by servers/Git repositories (private key material is never returned). |
| `list_verifications` | read | List recent deduplicated-storage checks and repairs of a backup, with the last clean check. |
| `preview_retention` | read | Read-only: list the destination with the same listing code retention uses and report which versions/files a policy would keep or delete, with the rule that keeps each one. |
| `repair_backup` | write | Write tool: repair the damage found by the latest finished verification of a backup (re-verify candidates, salvage healthy chunks into fresh packs, retire damaged indexes so the next backup uploads missing chunks again). |
| `restore_history` | write | Restore a successful path, database, docker_volume, or git_repo backup. |
| `resume_schedules` | write | Start schedules, retries, verification and retention on an instance recovered from a backup (get_status shows the schedules-paused check). |
| `run_backup` | write | Start a backup run immediately. |
| `run_maintenance` | write | Run one history-maintenance pass now (retention pruning, log trim, orphan cache cleanup; same as POST /api/settings/maintenance). |
| `scan_stored_runs` | read | Read-only: scan only this backup's destination for backups that have no history row (archives with a final name, valid dedup manifests, S3 trees with their file list, plain local/SSH tree versions marked as possibly i… |
| `test_database` | write | Run SELECT 1 via native client or docker exec without saving a backup. |
| `test_git_repo` | read | Probe git ls-remote of an already-stored Git repository by id. |
| `test_restore` | write | Restore a backup run into a disposable target and check that it actually loads (database dumps load into a temporary container, archives extract to a temp dir, Git mirrors run git fsck, path trees are sampled and coun… |
| `test_s3_profile` | read | Test connectivity/credentials of an already-stored S3 profile by id (no persisting). |
| `test_server` | read | SSH connectivity + rsync/scp (and related) capability check for a server. |
| `toggle_backup` | write | Enable or disable a backup schedule. |
| `update_backup` | write | Partially update a backup configuration by id: omitted fields keep their stored values, explicit null clears/resets (blank secrets keep the stored secret). |
| `update_git_repo` | write | Partially update a Git repository by id: omitted fields keep stored values; explicit sshKeyId=null clears the key (SSH URLs still require a key). |
| `update_s3_profile` | write | Partially update an S3 profile by id: omitted fields keep stored values, blank/omitted secretAccessKey keeps the stored secret. |
| `update_server` | write | Partially update an SSH server by id: omitted fields keep their stored values, blank password/privateKey keep the stored secret, null clears key references. |
| `validate_backup` | read | Probe source/destination endpoints without transferring data. |
| `verify_backup` | read | Read-only: start an asynchronous verification job for the deduplicated chunk store of a backup (manifests, indexes, pack sizes, every chunk resolves; readData=true reads every pack once and verifies its sha256 and eve… |
<!-- mcp-tools:end -->

Left out on purpose: encryption keys, Bro Space, API tokens, sign-in and settings
changes. Most of those need a browser session anyway.

## Prometheus metrics

`GET /api/metrics` exposes backup health in Prometheus text exposition format
(`text/plain; version=0.0.4`). Create an API token with the **read_only**
permission (Settings → API & MCP): metrics are a `GET`, so the token can scrape them
without any write access.

```yaml
scrape_configs:
  - job_name: lazybackup
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials: lb_…
    static_configs:
      - targets: ["lazybackup.example.com:3000"]
```

Every per-backup series carries `backup_id` and `backup_name`: enabled,
overdue (no successful run when the schedule expected one, or a stuck run), running, last run/success timestamps, last run outcome, duration,
size, and `lazybackup_backup_runs_total{status="success|failed"}` counters.
`lazybackup_backup_last_run_success` is omitted while a run is in progress,
and `lazybackup_storage_bytes` only appears after LazyBackup has warmed its
local storage cache — the endpoint never walks the disk. Deduplicated
verification adds `lazybackup_dedup_verify_problems` (backups whose latest
finished verification found problems) and
`lazybackup_last_verify_success_timestamp_seconds` (most recent successful
verification; omitted when never verified successfully). Restore tests add
`lazybackup_last_restore_test_success_timestamp_seconds{backup_id="…",backup_name="…"}`
(the latest successful restore test start per backup). The release gauges
work the same way: `lazybackup_update_available` (1/0) and
`lazybackup_security_advisories_affecting` (count) appear once the ~24 h
update/security check has finished, and a scrape never triggers a fetch.

Example alert rules:

```yaml
groups:
  - name: lazybackup
    rules:
      - alert: LazyBackupLastRunFailed
        expr: lazybackup_backup_enabled == 1 and lazybackup_backup_last_run_success == 0
        for: 10m
        labels: { severity: critical }
        annotations:
          summary: "Backup {{ $labels.backup_name }} failed"
      - alert: LazyBackupOverdue
        expr: lazybackup_backup_overdue == 1
        for: 30m
        labels: { severity: warning }
        annotations:
          summary: "Backup {{ $labels.backup_name }} is overdue"
      - alert: LazyBackupVerifyProblems
        expr: lazybackup_dedup_verify_problems > 0
        for: 10m
        labels: { severity: critical }
        annotations:
          summary: "Deduplicated backup verification found problems"
```

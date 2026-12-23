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

Tokens can manage backups, servers, S3 profiles, Git repositories and SSH keys. **Remote shell** (`exec_command` / `POST /api/servers/:id/exec`), **setting or changing backup commands** (`preBackupCommands`, `postBackupCommands`, `onFailureCommands`), **backing up a local path outside `BACKUP_STORAGE_PATH`**, and **retargeted restores** require the opt-in **Allow remote command execution** permission (browser sessions always have it). A Bearer token without it may only restore a run onto its original target (same path, database, volume, and host). Prefer HTTPS or a trusted LAN. Revoke tokens anytime from the same Settings tab. Destructive MCP tools (`delete_*`, `restore_history`, `exec_command`) require `confirm: true`. `cancel_run` and `cancel_restore` (write permission) stop a backup or restore that is active in this process; a backup ends failed with `Cancelled by user` and does not fire the failure webhook, while a cancelled restore ends failed with `Cancelled by user` and notes that the target may be partially modified. `restore_history` waits for the restore by default; pass `wait: false` to start it asynchronously and get `{ restoreId, status: "running" }` (follow with `GET /api/restores/:id`). `verify_backup` starts a verification job and waits by default; pass `wait: false` to get `{ verifyId, status: "running" }` and follow `get_verification` / `GET /api/verifications/:id`. `repair_backup` is a write tool (requires `confirm: true`; waits by default, `wait: false` returns `{ verifyId, status: "running" }`). `test_restore` runs a restore test of the latest successful run (or `historyId`) into a disposable target and waits by default; pass `wait: false` to get `{ verifyId, status: "running" }` and follow `get_verification`. It is a write tool (not available to read-only tokens) because it runs containers/shells, and setting `restoreTestImage` on create/update also requires `remote_exec`. Read-only tokens do not see the mutating tools including `cancel_restore`, `repair_backup` and `test_restore`.

Why local paths: `sourceKind=local` outside the backup storage root reads this host's own filesystem (the instance SQLite database, `~/.ssh`, application secrets), and the resulting artifact can be downloaded. The same applies to a local SQLite database file. Local destinations are likewise validated at save time: they must be under `BACKUP_STORAGE_PATH` unless `ALLOW_ARBITRARY_LOCAL_PATHS=true`.

An **authorize_keys** token may add/remove its own OpenSSH public key in a server's
`~/.ssh/authorized_keys` (`POST|DELETE /api/servers/:id/authorize-key`). It can be combined with
`read_only` and is implied by `remote_exec`; treat it as **shell-level access** to that server.
Each call is audited with the key fingerprint.

A **read_only** token can list/inspect, run `validate_backup`, preview a retention policy (`preview_retention` / `GET /api/backups/:id/retention-preview` — read-only, it lists the destination but deletes nothing), run a **quick** deduplicated-store verification (`verify_backup` with `readData: false` / `POST /api/backups/:id/verify`), read verification runs (`get_verification` / `GET /api/backups/:id/verify` / `GET /api/verifications/:id`), and test endpoints that are already stored (by id). Deep verification (`readData: true`) is refused with 403 for `read_only` tokens because it reads every pack and can cost egress; so is `repair_backup` / `POST /api/backups/:id/repair`. A read_only token cannot create/run/delete backups, cannot download backup artifacts (`GET /api/history/[id]/download` returns 403 — contents are data, not monitoring), cannot browse or download individual backup files (`GET /api/history/[id]/files*` returns 403 and `list_backup_files` is hidden), and cannot call ad-hoc probe endpoints that accept a caller-supplied host or URL (`POST /api/servers/test`, `/api/s3-profiles/test`, `/api/git-repos/test`, `/api/backups/database/test`, MCP `test_database`) — those would otherwise be usable for SSRF / port scanning. Registering a new passkey also requires a fresh password/passkey check.

Write tokens can browse a path/volume run's files with `list_backup_files`
(`historyId`, optional `path`, `search`, `cursor`, `limit`; returns the same
ready/indexing/waiting states as the REST route) and pass `includePaths` to
`restore_history` for a selective restore. See
[Browse files and selective restore](./selective-restore.md).

`get_history` and `get_restore` return the **end** of the log, where errors are.
Pass `logOffset` / `logLimit` to read the rest (`logStart` and `logTotalChars`
tell you where you are). `update_backup`, `update_server`, `update_s3_profile`
and `update_git_repo` only change the fields you send. `get_backup_schema`
returns every field `create_backup` accepts.

## Tools

This table is generated from the code. The REST equivalent of each tool is in the
[API reference](./api-reference.md).

<!-- mcp-tools:start -->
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
overdue, running, last run/success timestamps, last run outcome, duration,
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

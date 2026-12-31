# Using LazyBackup

The short path from a fresh install to a backup you have restored and alerts
that reach you. Every option is listed in the [feature reference](./features.md).

## 1. First backup

1. **Set a password.** On first visit, set an app password or skip. Skipping
   leaves the dashboard and API open to anyone who can reach the address (the
   app warns before you skip, and warns when the page was opened from another
   device). Change it later under **Settings → Sign-in & access**; passkeys are
   there too (the first passkey needs a locked instance).
2. **Choose your timezone.** **Settings → General** → Timezone. Schedules, next
   run times and version folder names use UTC until you set it; see
   [Timezone](./troubleshooting.md#timezone-is-utc-by-default).
3. **Add connections** (only the ones you need):
   - **Connections → Servers**: host, user and SSH key. Use **Test connection**
     to check rsync (and Docker). A server used in a transfer needs key auth;
     password-only servers can switch with **Switch to SSH key**.
   - **Connections → S3**: endpoint, region, bucket and keys — see
     [S3-compatible storage](./s3.md). For storage at home
     (MinIO, a NAS), tick **This storage is on my local network**.
   - **Connections → Git**: remote URL and an SSH key for private remotes.
4. **Create a backup** under **Backups → New**. Pick **From** and **To** (this
   host, a server, S3 or a Bro Space friend; Git as source), then what to back
   up: a folder, Docker volume, database, Git repository or LazyBackup itself.
   The default local destination is `/backups/<server>/<name>`. Set a cron
   schedule (or leave the default) and adjust what you need:
   - **Several at once**: for Docker volumes and PostgreSQL/MySQL/MariaDB, use
     **Select several** or **List databases** to create one backup per item.
   - **Versions** are on by default for new backups (keep the newest 7); switch
     to count or daily/weekly/monthly retention, or turn them off (one restore
     point, replaced each run). **Preview** shows what would be kept or deleted.
     Excludes follow rsync's rules; **Only some folders** narrows folder backups.
   - **Deduplicated storage** is on by default for new backups except plain
     folders to local or SSH destinations, which stay browsable hard-linked
     copies. Dedup stores only new content-defined chunks; see
     [Deduplicated storage](./dedup.md).
   - **Encryption** needs an age key first (**Settings → Encryption → Create new
     key**, export and store the private key offline). Bro Space always encrypts.
   - Optional **pre-backup**, **post-backup** and **on-failure** commands run on
     the source host and receive `LB_BACKUP_ID`, `LB_BACKUP_NAME`,
     `LB_HISTORY_ID`, `LB_STATUS`, `LB_ARTIFACT` and `LB_ERROR`.
5. **Run it** with **Run now** (or wait for the schedule), then open **History**
   to see the result. The run page has the full log, warnings and any errors;
   **Cancel run** stops a running job. **Validate** on the backup page checks
   connections and paths without transferring data.

If the run fails, see [A run failed](./troubleshooting.md#a-run-failed).

## 2. Restore test

A backup you have not restored is only a hope. Prove it:

1. **Automated restore test.** On the backup page click **Restore test** (or set
   a **Restore test** interval under the backup's schedule, 1–365 days). It
   restores the latest successful run into a throwaway target — a disposable
   Docker database container, temporary directory, or temporary SQLite file —
   and checks it loads. It never touches the real data. Results are shown in
   History, on the backup page and on **Status**; a failing streak sends the
   failure webhook. Database/volume tests need Docker and temp space on the
   chosen host; Bro Space destinations cannot run restore tests.
2. **Restore by hand.** Open a successful run in **History** and click
   **Restore path / Restore DB / Restore volume / Restore Git**. Choose the
   original target or another host, and restore in place or to a fresh copy.
   Path restores default to a new `<sourcePath>-restore-<timestamp>` folder and
   database restores to a new `<name>_restore_<yyyymmdd>` database, created if
   missing. On a rebuilt database server, open **Connection on the target** and
   type the new login; roles and grants are not in the dump, so create the user
   first. In-place restores (and volume and Git restores) require confirming
   the target. Artifacts on S3, Bro Space or an SSH destination with key auth are
   pulled here first; password-only SSH destinations cannot pull. Every attempt
   is recorded on the run page under **Restores from this run**, with a live log
   and **Cancel restore**.
3. **Browse files.** For path and Docker volume runs, **Browse files** lets you
   inspect folders, search, download single files or a `.tar.gz`, and restore
   only selected files/folders — see
   [Browse files and selective restore](./selective-restore.md).
4. **Verify deduplicated storage.** For deduplicated backups, **Verify** on the
   backup page runs a quick or deep check; scheduled checks live under
   **Settings → Data & maintenance**. **Repair** salvages healthy chunks after
   damage. See [Deduplicated storage](./dedup.md).
5. **Back up LazyBackup itself.** Create a backup with the source type
   **LazyBackup instance** (SQLite, age vault and SSH key rows; passphrase
   required for non-local destinations). Keep the passphrase elsewhere. Download the
   **Recovery sheet** from its page: it lists what you need, without secrets. On
   a fresh install, `/recover` restores it from an uploaded file, S3, an SSH
   server or a Bro Space friend; see [Install](./install.md).

## 3. Alerts

1. **Failure webhook.** Under **Settings → Notifications**, set a webhook URL and
   choose a preset (Discord, Telegram, Gotify, Uptime Kuma, ntfy, Slack) or write
   your own body with `{{tags}}` such as `{{event}}`, `{{backupName}}` and
   `{{errorMessage}}`. Use **Send test notification**. It also sends
   `backup.overdue`, `backup.verify_failed`, `backup.restore_test_failed`,
   `restore.failed` and `instance.startup_failed`; undelivered alerts are retried
   for up to 3 days. Details: [Notifications](./notifications.md).
2. **Success ping** (optional). Add a Healthchecks.io / Uptime Kuma ping URL so
   you hear when backups stop succeeding as well as when they fail. Bro Space
   pings are sent only after the friend confirms delivery.
3. **Overdue alerts** (on by default). A schedule that silently stops running
   alerts once per overdue stretch; a stuck run is reported too and is not
   killed. Set a **run time limit** on a backup if a hung transfer should fail
   and alert by itself.
4. **Scheduled retries.** Failed scheduled runs retry after 5, 15 and 45 minutes
   (0–3 retries, default 1) before the failure webhook fires; a later success
   marks the failed attempt **Recovered by retry**. Set the count under
   **Settings → General**.
5. **Check Status.** The **Status** page lists what is unprotected or untested
   (failed runs, missing restore proof, single restore point, missing alert
   channel, key export, disk space, dedup checks and updates).

## More

- [Features](./features.md) · [Deduplicated storage](./dedup.md) ·
  [Bro Space](./bro-space.md) · [MCP and API tokens](./mcp.md) ·
  [Configuration](./configuration.md) · [Operations](./operations.md) ·
  [Troubleshooting](./troubleshooting.md)

# Troubleshooting

Start with the run that failed: History → click it. The error summary is at the
top (`Backup failed`), and the full output is under **Log Output** (Pre-Backup
Commands, Backup Transfer, File Retention, Post-Backup Commands, On-Failure
Commands). A running backup shows a live log on the same page. Run logs keep
the last 512 KiB; logs older than 30 days are trimmed to the last 16 KB.

For container or startup problems, read the app log:

```bash
docker compose logs --tail=200 lazybackup
```

If your container has another name (for example because you changed
`container_name`), use `docker logs lazybackup` with that name instead. A
container that cannot start answers `503` on `/api/health`; the reason is in
that log, on the **Status** page and in the banner.

## A run failed

The destination is unchanged when the error says so (for example an empty
source or a failed pre-backup command). Otherwise fix the cause and run the
backup again with **Run now**. Scheduled failures retry automatically 5, 15 and
45 minutes later when retries are enabled (Settings → General, default 1) and
the failure webhook waits until the retries run out. **Validate** on the backup
page checks connections and paths without transferring anything.

Common messages, taken from the run log:

| Message | Fix |
|---------|-----|
| `Source is empty: no files to back up in … but an earlier run had some.` | The folder is empty or its disk/share is not mounted; the destination was not changed. Check the mount and the exclude patterns. If the source is really meant to be empty, turn on **Allow empty source**. |
| `Source is empty: database … has no tables, but earlier backups of it had some.` | Wrong database or empty/unmigrated server; the destination was not changed. If it is meant to be empty, turn on **Allow empty database**. |
| `Docker volume "…" was not found on … Backups are not created for missing volumes.` | Check the volume name with `docker volume ls` on the source host, or that this host's Docker socket is mounted. |
| `"…" uses password login. Backups that move files over SSH need key authentication — open the server in Connections and use "Switch to SSH key".` | Open the server in **Connections** and click **Switch to SSH key** (password auth still works for Test connection and listing). |
| `SSH authentication failed for …` / `SSH connection to … was refused` / `timed out` / `Could not resolve SSH host …` | Wrong user, password or key; wrong port or host; the server is down or a firewall blocks it. Test the connection in Connections → Servers. |
| `This server gives SSH access without a full shell (for example Hetzner Storage Box or rsync.net). …` | The account has no real shell, so it cannot be used as a Server yet. Mount it on a machine and use the mounted folder as a local path ([Storage Box and rsync.net](#hetzner-storage-box-and-rsyncnet)). |
| `SSH host key mismatch for …` | The server's host key changed (reinstall or new machine). If the change is legitimate, remove that host's line from the known_hosts file next to `data.db` (`ssh_known_hosts`, or the path in `LAZYBACKUP_KNOWN_HOSTS`) and test again. |
| `rsync is not available on …` / `git is not installed on this host` / `The Docker CLI is not installed in this environment` | Install the missing tool on that host. The official image already includes `rsync`, `ssh`, `git` and the Docker CLI. |
| `Docker is not available on this host.` | The image has the Docker CLI but no socket. Mount `/var/run/docker.sock` (root-equivalent; see the warning on the backup form) or add this host as a Server over SSH and use that server instead. |
| `Not enough disk space to start this run: …` or `Low disk space: …` | Free space on the named filesystem, or point `TMPDIR` at a larger disk ([Temp directory](./configuration.md#temp-directory-tmpdir)). The abort message names whether the temp dir or the destination is short. `DISK_PREFLIGHT=warn` turns the abort into a warning. |
| `Encryption is enabled but no age key is configured. Generate a key in Settings → Encryption.` | Create or import an age key under Settings → Encryption, or turn encryption off for this backup. |
| `Encryption is required for this backup (friend destinations always encrypt). Create an encryption key in Settings → Encryption first.` | Bro Space destinations always encrypt. Create an age key first. |
| `None of the keys in your vault (or recovery keys) can decrypt this backup: …` / `Cannot decrypt: age private key is missing. Restore the key from Settings → Encryption.` | Import the exported private identity that made this backup (Settings → Encryption → Import existing identity). See [Recover a backup with only an age key](./operations.md#recover-a-backup-with-only-an-age-key). |
| `Archive self-test failed: …` | The archive or dump was already broken when it was packed (cut stream, disk error, crashed dump tool, full temp disk). Read the lines just above it for the tool error and run the backup again. |
| `Backup artifact missing from S3: …` / `S3 refused to delete …` / `AccessDenied` / `NoSuchBucket` | Check the bucket and endpoint fields (the endpoint is the account URL, not the bucket URL), the region and the key's permissions ([S3 permissions](./s3.md#minimal-permissions)). For a bucket on your LAN, set `ALLOW_PRIVATE_S3_ENDPOINTS=true`. |
| `Pre-backup command failed (exit N): …` | The command printed why right after it. A failing pre-backup command stops the run before any destination work. |
| `Instance backups require an archive passphrase unless the destination is local and under BACKUP_STORAGE_PATH` | Set an archive passphrase on the backup (required for S3, SSH, Bro Space and local destinations outside `BACKUP_STORAGE_PATH`), or choose a destination under `BACKUP_STORAGE_PATH`. |
| `SQLite database not found: … (is its disk mounted, or was the file moved?)` / `SQLite database is empty (0 bytes): …` | The source path is wrong or was unmounted/emptied; LazyBackup never creates a missing SQLite file. |
| `Docker is not available on the remote host (is the daemon running and is this user in the docker group?)` | On an SSH source server, the SSH user must be able to run `docker`; add it to the `docker` group or use a socket-mounted Docker client on this host instead. |
| `… is not the file this run recorded, but it is complete …` | A non-versioned destination has a newer file than this run's record (often after recovering an older instance copy). The restore dialog offers **Restore this newer file anyway** after checking it; if the file is damaged it is refused. See [Backups newer than the recovered records](./install.md#backups-newer-than-the-recovered-records). |
| A run shows **This backup finished with warnings** (for example a missing MySQL `EVENT` grant or hidden triggers/routines) | The backup succeeded; the warning lists what is missing. For MySQL/MariaDB events grant `EVENT` to the backup user (or use a user that has it). Other database notes are under [Features](./features.md). |

Failed restores have their own log: the restore dialog shows it live, and the
run page lists every attempt under **Restores from this run**. A restore that
cannot run here says whether the target was left unchanged or may be partially
modified.

## Hetzner Storage Box and rsync.net

Hetzner Storage Box (SSH on port 23) and rsync.net offer SSH keys, rsync and
SFTP, but **no full shell**: pipes, redirects and variables are rejected, and
only a fixed list of commands is available. LazyBackup's Server endpoints run
shell commands to probe rsync, create and list folders, land archives, keep
versions and clean up, so they cannot back up to or restore from a Storage Box
or rsync.net account directly yet. Test connection and Validate say so with the
message above; it is not a missing rsync and not a wrong port. The same applies
to encrypted folders, deduplicated storage and server sources. SMB or WebDAV
shares with no SSH at all are not LazyBackup Server entries either.

**Workaround: mount the storage on the LazyBackup host and use it as a local
folder.** The steps below are the usual SSHFS setup; they were **not tested
against a real Hetzner Storage Box or rsync.net account**.

1. Mount it on the machine that runs LazyBackup (FUSE/`sshfs` is not in the
   official image, so mount it on the host):

   ```bash
   mkdir -p /mnt/storagebox
   sshfs -p 23 u123456@u123456.your-storagebox.de:/home /mnt/storagebox
   # rsync.net: sshfs user@user.rsync.net: /mnt/storagebox
   ```

2. Pass the mount into the container as a volume (for example under
   `BACKUP_STORAGE_PATH`), then use that path as a **local** destination or
   source in LazyBackup (for example `/backups/storagebox/my-app`):

   ```yaml
   services:
     lazybackup:
       volumes:
         - /mnt/storagebox:/backups/storagebox
   ```

   For a manual install outside the container, use a path under
   `BACKUP_STORAGE_PATH` or set `ALLOW_ARBITRARY_LOCAL_PATHS=true`.

3. An unmounted folder looks like an ordinary empty local folder: backups would
   be written to the local disk instead of the storage. Add a pre-backup command
   that refuses to run when the mount is missing:

   ```bash
   mountpoint -q /backups/storagebox || { echo "Storage Box is not mounted"; exit 1; }
   ```

The mount must be readable and writable by the LazyBackup container. Host mounts
are not covered by LazyBackup's own Server tests: mount them first, then use
**Validate** on the backup and run a small test backup.

## Lost password

If the app password is lost (and no passkey works), run the reset script inside
the container. It removes the app password, signs out every browser session and
still works while LazyBackup is running:

```bash
docker exec -it lazybackup bun reset-password.js
```

It asks you to type `yes` first. To skip the question, or to remove passkeys
too, add `--yes` and/or `--passkeys`:

```bash
docker exec -it lazybackup bun reset-password.js --yes --passkeys
```

Without `--passkeys` registered passkeys still lock the instance, and you sign
in with one of them. With no password and no passkeys the script prints that the
instance is **OPEN**: anyone who can reach it has full access until you set a new
password under **Settings → Sign-in & access**. The script changes only the
SQLite database (`DATABASE_URL`; default `file:./data.db`, `/app/data/data.db`
in the container); no restart is needed.

For a manual install, run the same script from the repository:

```bash
DATABASE_URL=file:/path/to/data.db bun scripts/reset-password.js --yes
```

If the LazyBackup host itself is gone, see [Restore an instance by hand](./install.md#restore-an-instance-by-hand).

## Timezone is UTC by default

Schedules, next-run times, version folder names and retention buckets use UTC
until you choose a timezone under **Settings → General**. Changing the timezone
affects future schedules and runs; existing version folder names keep the name
they were created with (retention still orders them by their real start time).
The container's system clock timezone does not matter.

## Startup failed

If the container stays unhealthy or `/api/health` answers `503`, LazyBackup
could not finish starting; no scheduled backup runs. The page **Status** and the
banner show the reason to signed-in users, and `docker compose logs lazybackup`
shows the full startup error. A usual cause is a full disk while the automatic
`data.db.pre-…` snapshot was being written: free space and restart. To go back
to the previous release and its database snapshot, see
[Roll back an update](./operations.md#roll-back-an-update).

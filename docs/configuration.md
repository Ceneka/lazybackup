# Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `file:./data.db` | SQLite database location (`file:/app/data/data.db` in Docker). Runs in WAL mode: keep `data.db` with any `-wal`/`-shm`. Pre-upgrade snapshots (`data.db.pre-<version>-<timestamp>.db`, newest 3) are written next to it. |
| `BIND_ADDRESS` | `127.0.0.1` | Host address the Docker Compose web port binds to. Loopback only by default (a fresh instance has no password); set `0.0.0.0` after setting a password to reach it from your LAN, or your LAN IP. Old compose files published on all interfaces: set `BIND_ADDRESS=0.0.0.0` to keep that access. |
| `PORT` | `3000` | HTTP port (Compose interpolation) |
| `BACKUP_STORAGE_PATH` | `./backups` | Host directory for backup files (Compose mounts this at `/backups` and `/app/backups`) |
| `SSH_KEYS_PATH` | `./lazybackup-ssh` | Host SSH key directory (Docker Compose mounts it read-only at `/root/.ssh`; starts empty). Old compose files mounted `~/.ssh`: set `SSH_KEYS_PATH=~/.ssh` to keep that mount. |
| `AUTH_SECRET` | (auto in settings) | HMAC secret for session cookies; auto-generated in SQLite if unset |
| `AUTH_COOKIE_SECURE` | unset (`false`) | Set `true` only behind HTTPS; Secure cookies are dropped on plain HTTP |
| `ENABLE_HSTS` | unset (`false`) | Set `true` only when every request is HTTPS; prefer HSTS on the reverse proxy. Leave unset for HTTP/LAN. |
| `AUTH_TRUST_PROXY` | unset (`false`) | Trust `X-Forwarded-Host` / `X-Forwarded-Proto` / `X-Forwarded-For` for WebAuthn RP ID and login backoff. Set `true` only behind a reverse proxy that overwrites these headers. |
| `AUTH_PUBLIC_URL` | unset | Public origin for WebAuthn (overrides Host / forwarded headers), e.g. `https://backup.example.com` |
| `ALLOW_ARBITRARY_LOCAL_PATHS` | unset (`false`) | Allow local backup destinations outside `BACKUP_STORAGE_PATH`. Default denies paths outside the storage root. |
| `ALLOW_PRIVATE_S3_ENDPOINTS` | unset (`false`) | Allow S3-compatible endpoints on loopback/private IPs (LAN MinIO). Default denies loopback, RFC1918, link-local, and cloud metadata addresses. |
| `ALLOW_PRIVATE_PEER_URLS` | unset (`false`) | Allow Bro Space pairing/sync to RFC1918 and loopback URLs. Default allows `https://` anywhere and `http://` only for Tailscale (public `http://` is rejected). IMDS/link-local are always blocked. |
| `ALLOW_LAN_WEBHOOKS` | unset (`true`) | Allow HTTP webhooks/pings to localhost, RFC1918 and plain LAN hostnames (`http://ntfy:80`, `http://homeassistant:8123`, `http://nas.lan`); hostnames are checked after DNS, so a name resolving to a public address still needs HTTPS. IMDS/link-local are always blocked. Set `false` for public HTTPS only. |
| `LAZYBACKUP_KNOWN_HOSTS` | next to `DATABASE_URL` | SSH TOFU `known_hosts` file path (`ssh_known_hosts` in the data directory by default). |
| `GIT_MIRROR_CACHE_DIR` | `<instance data dir>/cache/git-mirrors` | Persistent bare Git mirror cache (one mirror per normalized repo URL) used for incremental fetches and stable dedup chunks. Defaults to `cache/git-mirrors` next to a `file:` `DATABASE_URL`; without one (and no override) Git backups clone to a temporary directory each run. Deleting a Git repository or changing its URL removes its cached mirror; deleting the directory manually is safe (the next run re-clones). |
| `DEDUP_ARCHIVE_STAGING` | `auto` | How deduplicated Docker volume and database backups feed the chunk store. `auto` streams the dump/volume tar straight into chunks (the host temp dir only holds ~2 packs, ~34 MiB) and stages the whole `.gz` in the temp dir first only when it has at least max(2 × the backup's last successful run, that size + 1 GiB) free. Staging lets the dump finish at source speed instead of upload speed (shorter source transaction). `stream` always streams; `stage` always stages (the pre-streaming behaviour). Each run logs its decision. The same setting governs **restores, downloads and deduplicated linked copies** of deduplicated backups: `auto` stages the rebuilt archive in the temp dir only when it has room for max(2 × the archive, archive + 1 GiB) (2 × the archive for encrypted downloads, which also write the `.age` copy) and otherwise streams it from the chunk store (database/volume restores read it twice: a verification pass, then the restore pass); a deduplicated copy into a deduplicated destination always streams in `auto`. Path and Git restores stream the same way (a full safety check pass, then a tar stream into the target); `auto` stages a path restore only when the temp dir also has room for the extracted copy. |
| `DEDUP_INDEX_CACHE_DIR` | `<instance data dir>/cache/dedup-index` | Local cache of the pack indexes of deduplicated **S3 and SSH** destinations (`<root>/<configId>/<sha256(destination)>/`), so landing, chunk GC and restore planning re-download only new indexes instead of one GET per pack every time; chunk GC also keeps the chunk ids of each retained manifest (`manifests/`), so it downloads only manifests that are new since the last run. Costs about 0.1% of the deduplicated data stored on those destinations, plus 32 bytes per chunk of each retained manifest (about 0.025% of each retained archive's size). Entries are byte-for-byte copies (encrypted indexes stay encrypted), validated against the live listing (size, S3 ETag, modification time) and pruned when the destination no longer has them; a corrupt entry is dropped and re-read automatically. Deleting a backup removes its cache; the maintenance janitor removes caches of deleted backups and destinations unused for 30 days. Deleting the directory manually is safe (the next run re-downloads). Without a file `DATABASE_URL` (and no override) there is no cache. |
| `DEDUP_INDEX_CACHE` | on | Set `off` to disable the index cache (every operation re-downloads every index, and chunk GC every manifest, as before); the next maintenance pass then removes any leftover cache directories. |
| `TMPDIR` | `/tmp` | Standard Unix variable: this host's temp directory (`os.tmpdir()`). It holds staged archives, the local SQLite snapshot, relayed transfers and the packs a deduplicated run is uploading; see [Temp directory](#temp-directory-tmpdir) for what still uses it and how to move it to a larger disk. |
| `DISK_PREFLIGHT` | `abort` | `warn` turns the per-run disk-space abort into a warning: runs that are certain not to fit (a whole archive larger than the free space on a filesystem of this host) start anyway, with a `Low disk space:` line. See [Disk space](#disk-space). |
| `BUN_BINARY` | first `bun` on `PATH` | Bun executable used for SQLite snapshots when the app runs under Node. |
| `PEER_LOCK_QUEUE_MAX` | `8` | Per-peer concurrent transfer slots; extra waiters get `429`. |
| `DISABLE_UPDATE_CHECK` | unset (`false`) | Set `true` to stop **all** outbound update requests. LazyBackup only ever contacts GitHub for this: `api.github.com/.../releases/latest` and `raw.githubusercontent.com/.../security/advisories.json` (one check per ~24 h, 5 s timeout, shared by dashboard, Status, Settings and metrics). No telemetry, analytics or other callbacks. |
| `TS_AUTHKEY` / `TS_HOSTNAME` | unset | Only for `docker-compose.tailscale.yml` (sidecar auth key / hostname). |

See [`.env.example`](../.env.example) for a copy-paste template.

## Maintenance (Settings → Data & maintenance)

These live in SQLite (settings KV), not in the environment:

| Setting | Default | Description |
|---------|---------|-------------|
| Delete finished runs older than (days) | `0` | `historyRetentionDays`. `0` keeps every run forever. When > 0, a daily janitor deletes **only** runs older than N days that are beyond the newest `historyKeepPerBackup` and whose artifact is already gone — failed runs that never landed anything, and rows whose files version/file retention already deleted. Runs with a live artifact, `running` rows, Bro Space rows still waiting for delivery, the latest successful run of each backup and a linked copy's parent run are never deleted. Finished `restore_runs` older than N days beyond the keep floor are pruned too, always keeping the latest successful restore of each backup. |
| Always keep the newest runs per backup | `50` | `historyKeepPerBackup`. Floor that is never pruned, whatever its age. |
| Quick check every (days) | `7` | `dedupVerifyIntervalDays`. Scheduled metadata check (manifests, indexes, pack sizes, chunk resolution, plus packs already known damaged) for deduplicated backups with a successful run. `0` = off; max 365. |
| Deep check every (days) | `0` | `dedupDeepVerifyIntervalDays`. Scheduled deep check that also reads every pack once and verifies its SHA-256 and every chunk blob; on S3 this can incur traffic cost. `0` = off (default); max 365. A deep check also satisfies the quick schedule. |

- The scheduler for deduplicated storage checks runs its first pass 15 minutes after startup, then hourly, running at most 2 checks/repairs at once; extra due backups wait for the next pass. A failed attempt waits 24 hours before the next scheduled one. A deep check on a Bro Space peer does not transfer backup data (the friend hashes its own disk).
- The janitor runs ~5 minutes after startup and then every 24 hours; **Clean up now** (`POST /api/settings/maintenance`) runs one pass immediately and returns the counts.
- Logs older than 30 days keep only their last 16 KB (same `…[truncated N characters]` marker as the 512 KB write cap) for both `backup_history` and `restore_runs`. `audit_log` rows older than 180 days are pruned in the same pass. Finished verification/repair runs keep the newest 20 per backup plus its latest verify and latest deep verify; running and waiting rows are never pruned.
- After a pass that changed anything the WAL is checkpointed (`PRAGMA wal_checkpoint(TRUNCATE)`), and `VACUUM` runs when the freelist holds more than 25% of the database pages. Both keep long-running instances small; VACUUM briefly locks the database.
- At startup, crash leftovers are removed: `os.tmpdir()` entries named `lazybackup-*` (except the persistent `lazybackup-ssh`), `lbcm-*`, `lb-recall-*` and `lb-peer-upload-*` older than 1 hour, plus `.<name>.<random>.partial` files under `BACKUP_STORAGE_PATH` (bounded depth, `peers/` excluded, symlinks never followed).

## Disk space

- Each backup run logs a `Low disk space: …` warning (the run continues), one line per tight filesystem, saying what the space is for and how to fix it. What is checked depends on the run:
  - **Host temp dir**, only when the run uses it: runs that stage an archive, snapshot or relay there (see below) need `max(1 GiB, 2 × the last successful run)` (a local SQLite source counts its database file too); deduplicated runs that stream need only 256 MiB (up to three packs of at most 64 MiB, normally ~16 MiB each); runs that never write there (plain rsync folder transfers, volume/database dumps written in place to an unencrypted local destination) skip the check.
  - **Local destination**: deduplicated backups need `max(1 GiB, 2 × the new data stored by the last run)` (manifest + new packs), plain folder trees `max(1 GiB, 2 × the bytes changed last run)`, archives `max(1 GiB, 2 × the last run)`; 1 GiB without history.
  - When the temp dir and the local destination are on the same filesystem, both needs are added up and reported in one line.
  - A server SQLite source warns in the dump output when its snapshot directory (`${TMPDIR:-/tmp}` on that server) has less free space than the database file.
- A run is **aborted before it starts** (before pre-backup commands or any destination work) when it is certain not to fit: a whole archive must be written to a filesystem on this host and that filesystem has less free space than the last successful run's archive (1×, not the 2× of the warning). That covers archives staged in the temp dir (non-deduplicated volume, database, Git, instance and encrypted folder archives for S3, Bro Space, SSH or encrypted destinations, and `DEDUP_ARCHIVE_STAGING=stage`), sized by the last run's archive, and non-deduplicated archives written to a local destination, sized by the last stored artifact (encrypted ones are also staged in the temp dir; when both share a filesystem the two are added up). Archive linked copies run the same check, sized from the parent run. The run fails with one `Not enough disk space to start this run: …` message naming the filesystem, free vs needed and the fix; it stays retryable, since another job's retention can free the space. Deduplicated destinations, streamed deduplicated runs, plain folder trees, SQLite snapshots, first runs and filesystems whose free space cannot be read never abort. Set `DISK_PREFLIGHT=warn` to keep the old warning-only behaviour.
- Status warns when `BACKUP_STORAGE_PATH` or `os.tmpdir()` is under 10% or 5 GiB free, and fails the check under 2% or 1 GiB.
- The dashboard storage card shows free/total for the storage filesystem, and Prometheus exposes `lazybackup_storage_free_bytes` and `lazybackup_storage_total_bytes` (statfs at scrape).

### Temp directory (TMPDIR)

LazyBackup writes its host temp files under `os.tmpdir()`, which follows the standard `TMPDIR` variable (default `/tmp`, often a small tmpfs). Deduplicated backups stream into the chunk store and keep only the packs being uploaded there, but these still use the temp dir:

- non-deduplicated Docker volume and database backups to S3, Bro Space, an SSH destination or with encryption (the archive is staged before it is uploaded; an unencrypted local destination is written in place instead);
- local SQLite sources (a database-sized snapshot, deduplicated or not);
- non-deduplicated Git and instance backups (the archive), encrypted folder backups (the archive, plus a copy of the folder for SSH and S3 sources), server → server folder transfers that fall back to a relay, server → S3 and S3 → SSH/S3 folder transfers;
- `DEDUP_ARCHIVE_STAGING=stage` (or `auto` when the temp dir clearly has room);
- restores and downloads of deduplicated backups that choose to stage, every restore of a non-deduplicated backup that must be downloaded or decrypted first, and linked copies into a non-deduplicated destination.

To move it, point `TMPDIR` at a larger disk:

- bare metal: `TMPDIR=/data/tmp bun run start`, or `Environment=TMPDIR=/data/tmp` in the systemd unit;
- Docker: `-e TMPDIR=/data/tmp` with a volume mounted at `/data/tmp`, or simply mount a volume at `/tmp`.

The directory must exist and be writable. Status shows the temp dir and its free space, and the startup crash-leftover sweep follows it. SSH control sockets (`lbcm-*`) also live there; when the `TMPDIR` path is too long for a Unix socket (about 100 bytes) they fall back to the SSH temp directory automatically. On a **server source**, the SQLite snapshot goes to that server's `${TMPDIR:-/tmp}`: set `TMPDIR` for the SSH user (for example in `/etc/environment`, which `pam_env` applies to SSH commands on most distributions) to move it.

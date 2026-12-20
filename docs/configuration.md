# Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `file:./data.db` | SQLite database location (`file:/app/data/data.db` in Docker). Runs in WAL mode: keep `data.db` with any `-wal`/`-shm`. Pre-upgrade snapshots (`data.db.pre-<version>-<timestamp>.db`, newest 3) are written next to it. |
| `PORT` | `3000` | HTTP port (Compose interpolation) |
| `BACKUP_STORAGE_PATH` | `./backups` | Host directory for backup files (Compose mounts this at `/backups` and `/app/backups`) |
| `SSH_KEYS_PATH` | `~/.ssh` | System SSH keys (Docker mount, read-only) |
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
| `DEDUP_INDEX_CACHE_DIR` | `<instance data dir>/cache/dedup-index` | Local cache of the pack indexes of deduplicated **S3 and SSH** destinations (`<root>/<configId>/<sha256(destination)>/`), so landing, chunk GC and restore planning re-download only new indexes instead of one GET per pack every time. Costs about 0.1% of the deduplicated data stored on those destinations. Entries are byte-for-byte copies (encrypted indexes stay encrypted), validated against the live listing (size, S3 ETag, modification time) and pruned when the destination no longer has them; a corrupt entry is dropped and re-read automatically. Deleting a backup removes its cache; the maintenance janitor removes caches of deleted backups and destinations unused for 30 days. Deleting the directory manually is safe (the next run re-downloads). Without a file `DATABASE_URL` (and no override) there is no cache. |
| `DEDUP_INDEX_CACHE` | on | Set `off` to disable the index cache (every operation re-downloads every index, as before); the next maintenance pass then removes any leftover cache directories. |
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

- The janitor runs ~5 minutes after startup and then every 24 hours; **Clean up now** (`POST /api/settings/maintenance`) runs one pass immediately and returns the counts.
- Logs older than 30 days keep only their last 16 KB (same `…[truncated N characters]` marker as the 512 KB write cap) for both `backup_history` and `restore_runs`. `audit_log` rows older than 180 days are pruned in the same pass.
- After a pass that changed anything the WAL is checkpointed (`PRAGMA wal_checkpoint(TRUNCATE)`), and `VACUUM` runs when the freelist holds more than 25% of the database pages. Both keep long-running instances small; VACUUM briefly locks the database.
- At startup, crash leftovers are removed: `os.tmpdir()` entries named `lazybackup-*` (except the persistent `lazybackup-ssh`), `lbcm-*`, `lb-recall-*` and `lb-peer-upload-*` older than 1 hour, plus `.<name>.<random>.partial` files under `BACKUP_STORAGE_PATH` (bounded depth, `peers/` excluded, symlinks never followed).

## Disk space

- Each backup run logs a `Low disk space: …` warning (never fails the run) when the host temp directory or a local destination has less free space than `max(1 GiB, 2 × the config's last successful run size)`.
- Status warns when `BACKUP_STORAGE_PATH` or `os.tmpdir()` is under 10% or 5 GiB free, and fails the check under 2% or 1 GiB.
- The dashboard storage card shows free/total for the storage filesystem, and Prometheus exposes `lazybackup_storage_free_bytes` and `lazybackup_storage_total_bytes` (statfs at scrape).

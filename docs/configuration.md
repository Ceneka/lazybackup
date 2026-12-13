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
| `BUN_BINARY` | first `bun` on `PATH` | Bun executable used for SQLite snapshots when the app runs under Node. |
| `PEER_LOCK_QUEUE_MAX` | `8` | Per-peer concurrent transfer slots; extra waiters get `429`. |
| `TS_AUTHKEY` / `TS_HOSTNAME` | unset | Only for `docker-compose.tailscale.yml` (sidecar auth key / hostname). |

See [`.env.example`](../.env.example) for a copy-paste template.

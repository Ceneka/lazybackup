# LazyBackup — From → To backups

[![CI](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml/badge.svg)](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/Ceneka/lazybackup)](./LICENSE)
[![GHCR](https://img.shields.io/badge/GHCR-ceneka%2Flazybackup-blue)](https://github.com/Ceneka/lazybackup/pkgs/container/lazybackup)
[![Release](https://img.shields.io/github/v/release/Ceneka/lazybackup)](https://github.com/Ceneka/lazybackup/releases/latest)
[![Stars](https://img.shields.io/github/stars/Ceneka/lazybackup)](https://github.com/Ceneka/lazybackup/stargazers)

**[lazy.zic.ar](https://lazy.zic.ar)** · **[GitHub](https://github.com/Ceneka/lazybackup)**

LazyBackup is a self-hosted web app for **From → To** backups between endpoints: **this host (local)**,
any configured **Server**, **S3-compatible** storage, a **Bro Space peer**, or a **Git** remote
(source only). Connect over SSH, schedule jobs with cron, and transfer filesystem paths, Docker
volumes, logical database dumps, Git bare mirrors, or the LazyBackup instance itself — including
**server→server** (ephemeral direct or relay) and landings on S3 or a friend's disk.

**Why not just rsync/cron?** UI, schedules, retention, restore, and encryption without a pile of scripts — [lazy.zic.ar/compare](https://lazy.zic.ar/compare).

![Dashboard](docs/screenshots/dashboard.png)

![Backup configurations](docs/screenshots/backups.png)

![Age encryption](docs/screenshots/encryption.png)

## Getting started

### Prerequisites

- **Bun 1.4+** (the Docker image and CI pin 1.4.4). The Next.js process can also run on **Node 20+**, but `bun` must be on `PATH`: the SQLite snapshot helper shells out to it, and `bun run db:migrate` is Bun-only.
- SSH access to your servers.
- **SSH key authentication** on each server endpoint used in a backup transfer (rsync/scp run from the LazyBackup host and need a key). Password auth still works for **Test connection** and other SSH control operations (list volumes/containers, etc.).
- `rsync`, `openssh-client`, and `git` on the host running LazyBackup (Git repository sources clone a bare mirror on this host).
- **Not in the official image:** the Docker CLI and `pg_dump`/`mysqldump`. Local Docker-volume packing and local database dumps need an SSH server source, or a custom image with those tools. The image ships `rsync`, `ssh`, `git`, `curl` and SQLite.

### Docker (recommended)

```bash
docker run -d \
  --name lazybackup \
  --restart unless-stopped \
  -p 3000:3000 \
  -v lazybackup_data:/app/data \
  -v ./backups:/backups \
  -v ~/.ssh:/root/.ssh:ro \
  -e DATABASE_URL=file:/app/data/data.db \
  -e BACKUP_STORAGE_PATH=/backups \
  ghcr.io/ceneka/lazybackup:latest
```

The image is multi-arch (`linux/amd64` and `linux/arm64`). `:latest` moves on every `v*` release;
pin `ghcr.io/ceneka/lazybackup:v0.4.3` if you prefer reproducible upgrades.

Or with Docker Compose (pulls the image, persists the database volume). No `.env` is required —
defaults are port 3000 and `./backups` on the host.

```bash
docker compose up -d
```

**`.env` and Compose:** Compose uses `.env` only for **interpolation** — `PORT`,
`BACKUP_STORAGE_PATH` and `SSH_KEYS_PATH` change the published port and the bind mounts. Other
variables (`AUTH_COOKIE_SECURE`, `ENABLE_HSTS`, `AUTH_TRUST_PROXY`, `AUTH_PUBLIC_URL`,
`ALLOW_*`, …) are commented in the compose `environment:` block: uncomment them there, or add an
`env_file: .env`, for them to reach the container. `DATABASE_URL` is fixed to
`file:/app/data/data.db` by Compose.

To build a local image instead of pulling GHCR:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Open [http://localhost:3000](http://localhost:3000) (or `http://<lan-ip>:3000` on your network).

> **HTTP vs HTTPS:** On plain HTTP (typical LAN), leave `AUTH_COOKIE_SECURE` unset so the app password session cookie works. Set `AUTH_COOKIE_SECURE=true` only when the UI is served over HTTPS.

### Hardening checklist

Do these before the instance is reachable from anything you do not trust:

- **Close the door first.** Compose publishes port 3000 on all interfaces and a fresh instance has **no password** until you set one. Bind loopback only (`-p 127.0.0.1:3000:3000`) or firewall the port before the first start, then add an app password and/or a passkey in **Settings → General**.
- **Mount only the SSH keys backups need.** Point `SSH_KEYS_PATH` at a dedicated directory (e.g. `./lazybackup-ssh`) instead of `~/.ssh`; the container can read every key in that directory.
- **The Docker socket is root-equivalent.** Only mount `/var/run/docker.sock` if you run a custom image that also contains the Docker CLI; treat such an instance as having host root. The official image has no Docker CLI, so local Docker-volume packing and local `docker exec` dumps need an SSH server source (the host itself works) or a custom image — see [Docker volume notes](#docker-volume-notes).
- **HTTPS settings only behind HTTPS.** Set `AUTH_COOKIE_SECURE=true` and `ENABLE_HSTS=true` only when every request is HTTPS (HSTS is usually better at the reverse proxy). On plain HTTP they break login or pin browsers to a broken origin.
- **Proxy trust is opt-in.** Set `AUTH_TRUST_PROXY=true` only behind a proxy that **overwrites** `X-Forwarded-Host` / `X-Forwarded-Proto` / `X-Forwarded-For`, and set `AUTH_PUBLIC_URL=https://backup.example.com` so passkeys use the right origin.
- **Never echo secrets in pre-backup commands.** Their output is stored in the run's history log (readable from History and by `remote_exec` API tokens). Use credentials already stored in the app instead.
- **Bro Space through a tunnel.** Mailbox transfers move in **4 MiB chunks**, so proxy request-body caps are not the limit; very large pulls and downloads still depend on the proxy's response limits and timeouts. Keep Bro Space on Tailscale/LAN for big datasets. Public peer URLs must be `https://`; plain `http://` is accepted only for Tailscale, or for LAN when `ALLOW_PRIVATE_PEER_URLS=true`.
- **Keep the TOFU pins.** The SSH `known_hosts` file defaults next to `DATABASE_URL` (`ssh_known_hosts`); set `LAZYBACKUP_KNOWN_HOSTS` to put it on persistent storage.

### Install catalogs

- **Unraid** — Community Applications XML: [`deploy/unraid/lazybackup.xml`](./deploy/unraid/lazybackup.xml) (`ghcr.io/ceneka/lazybackup:latest`, port 3000, data / backups / SSH mounts).
- **TrueNAS SCALE** — Compose: [`deploy/truenas/compose.yml`](./deploy/truenas/compose.yml) (same mounts as the root `docker-compose.yml`).
- **awesome-sysadmin** — ready-to-paste entry: [`deploy/awesome-sysadmin.md`](./deploy/awesome-sysadmin.md) (awesome-selfhosted's Backup section redirects there; the 12-month first-release rule is met from 2027-08).

### Manual install

```bash
git clone https://github.com/Ceneka/lazybackup.git
cd lazybackup
cp .env.example .env   # optional
bun install
bun run db:migrate
bun run dev        # development
# bun run build && bun run start   # production
```

Set `DATABASE_URL` if you want a custom SQLite path (default: `file:./data.db`).

## Features

- **From → To** — Endpoints: this host, SSH servers, S3-compatible storage (MinIO, R2, B2, AWS, …), **Bro Space peers**, or Git remotes (source only)
- **Server → Server** — Ephemeral SSH key for direct rsync, or relay via the LazyBackup host when peers can’t reach each other
- **Server management** — Add, edit, and test VPS connections (password or SSH key auth; keys are parsed on save)
- **Backup jobs** — Paths, Docker volumes, database dumps, Git bare mirrors, or the LazyBackup instance; 5-field cron schedules (validated on save); exclude patterns; pre-backup shell commands (a command exiting non-zero aborts the run before transferring and creates no recovery point)
- **Docker volumes** — Discover named volumes on this host or a source server, pack as `.tar.gz` to a destination path/prefix, restore from History. A missing volume fails the run instead of producing an empty archive. Packing streams `tar czf -` to LazyBackup; an unencrypted local destination is written in place (partial file, renamed on success), while S3/peer/SSH/encrypted destinations stage in the host's temp directory.
- **Database dumps** — Postgres / MySQL / MariaDB → `.sql.gz` (native client or `docker exec`); SQLite → `.sqlite.gz` (Bun `VACUUM INTO`, `sqlite3 .backup`, or a clearly-warned `cp` fallback); restore from History. A server source compresses on the server and **streams the dump straight to LazyBackup over SSH** — no dump file is written in the source's `/tmp`, only a one-byte pipeline status file and a `0600` password file (SQLite still needs a short-lived snapshot there because `.backup`/`VACUUM INTO` write a file; it is deleted afterwards). Dumps land `0600`; an unencrypted local destination is written directly (no second temp copy), other destinations stage in the host's temp directory. Remote restores stream the stored archive into the database client over SSH.
- **S3 profiles** — Source prefixes and destination prefixes for path trees and archives; bucket names and endpoints validated on save
- **Git repositories** — Connections → Git; clone `--mirror` with a vault SSH key (or public HTTPS) and land `.tar.gz` anywhere; unreachable hosts fail in ~20 s
- **Versioned backups** — Optional timestamped snapshots with automatic count-based retention
- **File retention** — Optional age-based cleanup for dump-style destinations (keep a minimum number of files); mutually exclusive with versioning
- **Automated scheduling** — In-process cron scheduler; set an app timezone so schedules run when you expect
- **History & dashboard** — Track runs, view logs, next run times, storage usage, and success rates; run logs keep the last 512 KiB (tail + truncation marker)
- **Restore** — One-click restore of paths, volumes, databases and Git mirrors from History, back to the source or onto another host; artifacts on S3, Bro or an SSH destination are pulled first, and SSH-destination pulls need key auth
- **Validate before run** — Probe SSH/S3/paths/DB without transferring (backup detail → Validate); last result is stored with a timestamp
- **Failure webhooks** — Customizable HTTPS webhook on backup failure (method, headers, `{{tag}}` body/URL templates; Discord / Telegram / Gotify / Kuma / ntfy / Slack presets)
- **Success pings** — Optional Healthchecks.io / Uptime Kuma-style ping (GET, POST or PUT) when a backup is actually delivered (Bro Space: after your friend confirms it stored it)
- **Optional app password** — Single-operator lock (set on first run or later in Settings); session cookie lasts 30 days
- **MCP / API tokens** — Let Cursor, Claude, or other agents manage backups via Streamable HTTP MCP at `/mcp` (Settings → API)
- **Encryption** — Age vault (active / retired / compromised keys), recovery recipients, passphrase-wrapped export (Settings → Encrypt); works with local, server, and S3 destinations
- **Instance backup** — Back up LazyBackup itself (SQLite + age vault + SSH key rows) as a schedulable job; a passphrase is required for any non-local destination
- **Passkeys** — WebAuthn login alongside or instead of the app password (Settings → General)
- **Bro Space** — Share encrypted backup space with a friend (Settings → Bro). Invite them to install **LazyBro**, or pair with another LazyBackup.
- **Update check** — Settings shows the running version and whether a newer GitHub release exists

**Docs:** [Features](https://lazy.zic.ar/features) · [Compare](https://lazy.zic.ar/compare) · [Changelog](https://lazy.zic.ar/changelog) · [CONTRIBUTING](./CONTRIBUTING.md) · [SECURITY](./SECURITY.md) · [CHANGELOG](./CHANGELOG.md) · static site [`landing/`](./landing)

## Tech stack

- **Frontend:** Next.js 15, React 19, Tailwind CSS, shadcn/ui
- **Backend:** Next.js API routes
- **Database:** SQLite (libSQL) with Drizzle ORM
- **Transfer:** rsync (preferred) with scp fallback; S3 via AWS SDK
- **Runtime:** Bun (image and CI); the Next process also runs on Node 20+ with `bun` on `PATH`

## Upgrade

Back up the SQLite file first (`data.db` plus any `-wal`/`-shm`), then pull the new image:

```bash
docker compose pull && docker compose up -d      # or: docker pull ghcr.io/ceneka/lazybackup:vX.Y.Z
```

Migrations run automatically at startup; there is no manual migration step. Behavior changes worth
knowing when coming from 0.3.x:

- **API body + CSRF:** cookie-authenticated mutations must be same-origin and send
  `Content-Type: application/json`; Bearer tokens are exempt from CSRF.
- **Tokens:** `read_only` tokens lost the ad-hoc probe endpoints (`POST /api/servers/test`, …); a
  token can only be created while the instance is locked (password or passkey).
- **Restores** require `confirm`, and retargeting requires `allowRetarget`.
- **Run logs** are capped at 512 KiB (the tail is kept, with a truncation marker).
- **Invalid cron** expressions are rejected when a backup is saved.
- **Partial config edits** keep the fields you did not send (omitted = keep, `null` = clear).
- **Bro Space:** public peer URLs must be `https://`.
- **Unknown `/api/*` paths** return JSON `404`; unsupported methods on static API paths return
  JSON `405` + `Allow` (dynamic routes keep Next's empty 405).

## Usage

1. **Optional password** — On first visit, set an app password or skip. Skipping leaves the dashboard and API open to anyone who can reach the address (the app warns before you skip); set or change it later under Settings → General. Passkeys also live there — the **first** passkey needs an existing password (or passkey) lock, then the password can be removed.
2. **Add a server** — Connections → Servers → add host, user, and SSH credentials. Use **Test connection** to verify rsync/scp (and Docker) availability. Prefer an SSH key for any server you will back up from or to.
3. **(Optional) S3 profile** — Connections → S3 → endpoint, bucket, and keys (path-style for MinIO/R2/B2 as needed).
4. **(Optional) Git repository** — Connections → Git → remote URL and an SSH key from Settings for private remotes. Backups clone a bare mirror on this host and store `.tar.gz` at the destination.
5. **Create a backup** — Backups → pick **From** and **To** (local, server, S3, Bro peer; Git as source), then **filesystem path**, **Docker volume**, **database**, **Git repository**, or **LazyBackup instance**. Default dest is `/backups/<server>/<name>` on this host when To is local (Git sources suggest `/backups/git/<repo>`). Optionally enable versioning or age-based file retention (mutually exclusive).
6. **Timezone** — Settings → General → choose the timezone used for cron schedules and “next run” times.
7. **Encryption (optional)** — Settings → Encrypt → generate an age key (export and acknowledge a copy), optionally add recovery recipients, then enable “Encrypt before storing” on a backup (or use a Bro destination). Create new keys instead of overwriting; old keys stay for decrypt.
8. **Backup this instance** — Settings → Encrypt → “Backup LazyBackup data”, or New Backup → local source → LazyBackup instance data. The archive holds SQLite, the age vault and **DB-stored** SSH key rows; key files referenced by path are not copied. A passphrase is required for non-local destinations. Restore is manual (replace DB / import keys).
9. **Passkeys (optional)** — Settings → General → Passkeys to register; use “Sign in with passkey” on `/login`.
10. **Bro Space (optional)** — Settings → Bro → save your address, create an invite, and send it to your friend. They install **[LazyBro](./bro/)** and paste the invite (or Accept below if they also run LazyBackup).
11. **Run or schedule** — Trigger a manual run or rely on the cron schedule. View results, logs, and storage under History and each backup’s detail page.
12. **Restore** — On a successful **path**, volume, database, or Git backup in History, restore back to the source (local path, SSH path, S3 prefix, named volume, DB, or a directory for the Git mirror), or onto a different host (History server picker). Artifacts on S3, Bro, or an SSH destination (key auth) are pulled onto this host first. Password-only SSH destinations cannot pull for restore. Download the artifact from History without restoring in place.

### LazyBro

See [`bro/README.md`](./bro/README.md). Your friend installs LazyBro, pastes your invite, picks a folder, and leaves it running. If they’re offline for a bit, that’s fine — backups still succeed and catch up later.

### Bro Space + Tailscale (CGNAT)

If friends can’t reach your LazyBackup from outside your network, Tailscale on **your** host is a common fix. LazyBackup does **not** ship Tailscale in the image (~50MB+). Use one of:

1. **Host Tailscale (keeps LAN `:3000`)** — install Tailscale on the machine, uncomment the `/var/run/tailscale` volume in `docker-compose.yml`, open Settings → Bro → **Use this address**.
2. **Compose overlay** — create an auth key, set `TS_AUTHKEY` in `.env`, then:

```bash
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d
```

   The app shares the Tailscale network namespace (`http://100.x.x.x:3000`). Host port publish is disabled in that mode.

### MCP (agent access)

Connect Cursor, Claude, VS Code, or other MCP clients to this instance:

1. **Lock the instance** with an app password or passkey. Tokens cannot be minted on an unprotected instance.
2. Open **Settings → API**, create a token, and copy it immediately (shown once). Creating a token requires a fresh step-up — your **current password** or a **passkey check**.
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

Tokens can manage backups and servers. **Remote shell** (`exec_command` / `POST /api/servers/:id/exec`) and **setting or changing pre-backup commands** require the opt-in **Allow remote command execution** permission (browser sessions always have it). Prefer HTTPS or a trusted LAN. Revoke tokens anytime from the same Settings tab. Destructive MCP tools (`delete_*`, `restore_history`, `exec_command`) require `confirm: true`.

An **authorize_keys** token may add/remove its own OpenSSH public key in a server's
`~/.ssh/authorized_keys` (`POST|DELETE /api/servers/:id/authorize-key`). It can be combined with
`read_only` and is implied by `remote_exec`; treat it as **shell-level access** to that server.
Each call is audited with the key fingerprint.

A **read_only** token can list/inspect, run `validate_backup`, and test endpoints that are already stored (by id). It cannot create/run/delete backups, cannot call ad-hoc probe endpoints that accept a caller-supplied host or URL (`POST /api/servers/test`, `/api/s3-profiles/test`, `/api/git-repos/test`, `/api/backups/database/test`, MCP `test_database`) — those would otherwise be usable for SSRF / port scanning. Registering a new passkey also requires a fresh password/passkey check.

### Failure notifications

Under **Settings → General**, configure a failure webhook:

- **Method** — `GET`, `POST`, or `PUT`
- **URL / headers / body** — support `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{errorMessage}}`, `{{endedAt}}`)
- **Presets** — Default JSON, Discord, Telegram, Gotify, Uptime Kuma (push), ntfy, Slack

Empty body (POST/PUT) sends the built-in JSON:

```json
{
  "event": "backup.failed",
  "backupName": "Daily DB",
  "configId": "…",
  "historyId": "…",
  "errorMessage": "…",
  "endedAt": "2026-08-10T12:00:00.000Z"
}
```

HTTPS is required (`http://` only for localhost/LAN). Empty URL disables notifications. Use **Send test notification** to verify.

### Success pings

Also under **Settings → General**, optionally configure a **success ping** (Healthchecks.io / Uptime Kuma style):

- Defaults to **GET** (paste your check’s ping URL); `POST` and `PUT` are accepted
- Same URL rules and optional `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{endedAt}}`)
- Presets — Healthchecks.io, Uptime Kuma (up), Gotify, Default JSON (POST)
- Empty URL disables pings; failures never fail the backup (fire-and-forget)
- For **Bro Space** destinations, the ping is deferred until the friend's LazyBro confirms it stored the backup (verified ACK). A backup that is only staged is `waiting`, not delivered; an offline friend is soft status, never a failure webhook.
- Use **Send test ping** to verify

POST/PUT with an empty body sends `{"event":"backup.succeeded",…}`.

### Secrets in the API

`GET` responses for servers, S3 profiles, and backups **never include** passwords, SSH private keys, S3 secret keys, or DB passwords. SSH key responses never include the PEM (`hasPrivateKeyContent` is a flag only). Bearer/MCP callers get a masked S3 `accessKeyId` (cookie sessions keep it for the edit form). Flags such as `hasPassword` / `hasPrivateKey` / `hasSecretAccessKey` / `hasDbPassword` tell the UI a secret is stored. On edit, leave those fields blank to keep the existing value.

`GET /api/settings/export` is advertised as non-secret: it drops auth/age secrets, masks webhook headers, and reduces webhook/success-ping URLs to scheme + host (their paths/queries often contain bot tokens or check UUIDs) and bodies to `***`.

### API conventions

Settings writes use `POST /api/settings` (`GET` lists current values with secrets stripped; `DELETE`
removes a key). `GET /api/backups/:id` exposes the last validate result as
`lastValidation: { ok, at, checks }`, not flat `lastValidatedAt` fields. Schedules are validated as
5-field cron expressions on create/update.

Unknown `/api/*` paths return JSON `404 { error }`. Unsupported methods on **static** API paths return
`405 { error }` with an `Allow` header, and `OPTIONS` returns `204` + `Allow`; routes with dynamic
segments keep Next.js's default empty `405`.

### CSRF and request rules

Cookie-authenticated mutations are same-origin only. The server rejects `POST`/`PUT`/`PATCH`/`DELETE` when the browser says `Sec-Fetch-Site` is cross-site/same-site, or (without that header) when an `Origin` host does not match the host the instance is served on (`AUTH_PUBLIC_URL`, then `X-Forwarded-Host` when `AUTH_TRUST_PROXY=true`, then `Host`). Bearer API tokens are exempt because they are not ambient credentials. API mutations that carry a body must use `Content-Type: application/json` (bodyless calls such as `POST /api/backups/:id/run` are unaffected).

### Docker volume notes

- Volume sources are a **source server** (SSH) **or this host**. Either way LazyBackup runs the `docker` CLI there (`docker volume inspect`, then an `alpine` helper), so the machine that owns the volume needs Docker and a user allowed to use it (`docker` group or root).
- **The official image does not include the Docker CLI.** Mounting `/var/run/docker.sock` alone is not enough; with only the socket you get `docker: not found`. To back up volumes that live on the **same machine** as a Docker-deployed LazyBackup, pick one:
  1. **Add the host as a Server (recommended).** Connections → Servers → add this machine over SSH with a key, then use it as the backup source like any VPS. Volumes stream over SSH and the app container needs no socket. From inside the container, reach the host with its LAN IP, or add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service and use `host.docker.internal`. Put the key's public half in the host user's `~/.ssh/authorized_keys`; that user must be able to run `docker`.
  2. **Custom image + socket.** Extend the official image with the Docker CLI and mount the socket (root-equivalent on the host — see the hardening checklist):
     ```dockerfile
     FROM ghcr.io/ceneka/lazybackup:latest
     RUN apk add --no-cache docker-cli
     ```
     ```yaml
     volumes:
       - /var/run/docker.sock:/var/run/docker.sock
     ```
  3. **[Manual install](#manual-install) with Bun** on the host. LazyBackup then uses the host's own `docker` CLI; the user running it needs Docker access.
- Packing uses a temporary `alpine` helper container; the host must be able to pull/run that image. The volume is inspected first, so a typo fails the run instead of backing up an auto-created empty volume. `tar` writes to stdout and the archive is streamed straight to the LazyBackup host (over SSH for a source server, via the local Docker CLI otherwise), so **no temporary archive is written on the source** — a VPS whose `/tmp` is a small tmpfs or nearly full can still back up a large volume. On LazyBackup, an unencrypted **local** destination receives the stream in place (`.<name>.<random>.partial`, renamed on success, removed on failure), so it is not copied through `/tmp`; S3, peer, SSH and encrypted destinations need free space for the staged archive in the host's `os.tmpdir()`. Restore validates members in streaming (large volumes are not capped at 500 000 entries) and streams the stored archive into `tar xzf -`; it deletes nothing from the volume before extracting, and a mid-stream failure leaves a partially restored volume (re-run the restore).
- Live database volumes can be inconsistent if written during backup — prefer the **database** source type for logical dumps, or stop the service first via pre-backup commands when you need a consistent filesystem snapshot.

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `file:./data.db` | SQLite database location (`file:/app/data/data.db` in Docker) |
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
| `ALLOW_LAN_WEBHOOKS` | unset (`true`) | Allow HTTP webhooks/pings to localhost and RFC1918 (LAN ntfy/Kuma). IMDS/link-local are always blocked. Set `false` for public HTTPS only. |
| `LAZYBACKUP_KNOWN_HOSTS` | next to `DATABASE_URL` | SSH TOFU `known_hosts` file path (`ssh_known_hosts` in the data directory by default). |
| `BUN_BINARY` | first `bun` on `PATH` | Bun executable used for SQLite snapshots when the app runs under Node. |
| `PEER_LOCK_QUEUE_MAX` | `8` | Per-peer concurrent transfer slots; extra waiters get `429`. |
| `TS_AUTHKEY` / `TS_HOSTNAME` | unset | Only for `docker-compose.tailscale.yml` (sidecar auth key / hostname). |

See [`.env.example`](./.env.example) for a copy-paste template.

## Development

```bash
bun run dev          # Start dev server
bun run lint         # ESLint
bun test --isolate   # Unit tests (CI mode; --isolate avoids process-wide Bun mocks)
bun run test:docker  # Alpine unit tests + production image smoke (musl / GHCR parity)
```

`test:docker` builds the Alpine image, runs `bun test` inside it, then starts the production image and hits `/api/health` (migrations + `@libsql` natives). Use this when changing Docker/native deps so host `bun run dev` success doesn’t hide Alpine failures.

See [AGENTS.md](./AGENTS.md) for architecture details aimed at contributors and AI agents.

## License

MIT — see [LICENSE](./LICENSE). Anyone may use, modify, and redistribute LazyBackup.

[Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Acknowledgements

- [Next.js](https://nextjs.org/)
- [Drizzle ORM](https://orm.drizzle.team/)
- [Tailwind CSS](https://tailwindcss.com/)
- [shadcn/ui](https://ui.shadcn.com/)

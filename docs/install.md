# Install

## Prerequisites

- **Bun 1.4+**. The Next.js process can also run on **Node 20+**, but `bun` must be on `PATH`: the SQLite snapshot helper shells out to it, and `bun run db:migrate` is Bun-only.
- SSH access to your servers.
- **SSH key authentication** on each server endpoint used in a backup transfer (rsync/scp run from the LazyBackup host and need a key). Password auth still works for **Test connection** and other SSH control operations (list volumes/containers, etc.); a password server can switch to a generated key in one click with **Switch to SSH key** on its page.
- `rsync`, `openssh-client`, and `git` on the host running LazyBackup (Git repository sources clone a bare mirror on this host).
- **In the official image:** the Docker CLI, `rsync`, `ssh`, `git`, `curl` and SQLite. **Not included:** `pg_dump`/`mysqldump` — for databases in containers use the Docker client (`docker exec`), or add a server that has the clients. Docker on this host also needs its socket mounted (optional, root-equivalent) or an SSH server source.

## Docker (recommended)

```bash
docker run -d \
  --name lazybackup \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v lazybackup_data:/app/data \
  -v ./backups:/backups \
  -e DATABASE_URL=file:/app/data/data.db \
  -e BACKUP_STORAGE_PATH=/backups \
  ghcr.io/ceneka/lazybackup:latest
```

The panel starts without a password, so the command publishes it on localhost only. Open
<http://localhost:3000>, set an app password, then drop the `127.0.0.1:` prefix if you want to
reach it from your LAN. `BACKUP_STORAGE_PATH=/backups` matters: without it backups land in
`/app/backups` inside the container and are lost when the container is recreated.

SSH keys can be generated in the app (Connections → Servers, or Settings → SSH keys). To reuse
keys you already have, mount a **dedicated** folder read-only, for example
`-v ./lazybackup-ssh:/root/.ssh:ro`, rather than your whole `~/.ssh`.

**Same machine as your database or Docker volumes?** The image includes the Docker CLI but no
`pg_dump`/`mysqldump`. Pick one:
1. **Mount the Docker socket (simplest).** Add `-v /var/run/docker.sock:/var/run/docker.sock` to
   the `docker run` command (or uncomment it in `docker-compose.yml`). The socket gives control of
   the whole host (root-equivalent), so only do this on an instance protected by an app password
   and not reachable from the internet.
2. **Add the host as an SSH server (no socket).** Use its LAN IP or the Docker bridge address
   (`172.17.0.1`) — or `host.docker.internal` with `extra_hosts: ["host.docker.internal:host-gateway"]`
   — not `localhost`, which is the container itself — and choose that server as the source. The SSH
   user needs Docker access for volumes and `docker exec` dumps.

For PostgreSQL/MySQL/MariaDB in containers, pick the Docker client (`docker exec`): it uses the
container's own client tools, which works with either option.

**Back up a folder of this machine?** Mount it read-only and use the path inside the container: add
`-v /srv/data:/source/data:ro` to the `docker run` command (or a `volumes:` entry in
`docker-compose.yml`) and pick `/source/data` as the source.

The image is multi-arch (`linux/amd64` and `linux/arm64`). `:latest` moves on every `v*` release;
pin a release tag (`ghcr.io/ceneka/lazybackup:vX.Y.Z`, see the
[latest release](https://github.com/Ceneka/lazybackup/releases/latest)) if you prefer reproducible upgrades.
The same image is copied to Docker Hub as `ceneka/lazybackup`, if you cannot use GHCR.

Or with Docker Compose (pulls the image, persists the database volume). No `.env` is required —
defaults are port 3000 on `127.0.0.1`, `./backups` for backups and `./lazybackup-ssh` for SSH keys.

```bash
docker compose up -d
```

**`.env` and Compose:** Compose uses `.env` only for **interpolation** — `BIND_ADDRESS` and
`PORT` change the published address and port, and `BACKUP_STORAGE_PATH` and `SSH_KEYS_PATH`
change the bind mounts. Other variables (`AUTH_COOKIE_SECURE`, `ENABLE_HSTS`,
`AUTH_TRUST_PROXY`, `AUTH_PUBLIC_URL`, `ALLOW_*`, …) are commented in the compose
`environment:` block: uncomment them there, or add an `env_file: .env`, for them to reach the
container. `DATABASE_URL` is fixed to `file:/app/data/data.db` by Compose.

**Already using an older `docker-compose.yml`?** The old Compose file published port 3000 on all
interfaces and mounted `~/.ssh`. After updating it, add `BIND_ADDRESS=0.0.0.0` and
`SSH_KEYS_PATH=~/.ssh` to `.env` to keep that access (or open the UI at
`http://localhost:3000` and create keys inside LazyBackup instead). The same applies to the
TrueNAS compose file.

To build a local image instead of pulling GHCR:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Open [http://localhost:3000](http://localhost:3000), set an app password, then set
`BIND_ADDRESS=0.0.0.0` in `.env` and run `docker compose up -d` again to reach it at
`http://<lan-ip>:3000` on your network.

> **HTTP vs HTTPS:** On plain HTTP (typical LAN), leave `AUTH_COOKIE_SECURE` unset so the app password session cookie works. Set `AUTH_COOKIE_SECURE=true` only when the UI is served over HTTPS.

Before the instance is reachable from anything you do not trust, go through the
[hardening checklist](../SECURITY.md#hardening-checklist). All environment variables are listed in
[Configuration](./configuration.md).

## Install catalogs

- **Unraid** — Community Applications XML: [`deploy/unraid/lazybackup.xml`](../deploy/unraid/lazybackup.xml) (`ghcr.io/ceneka/lazybackup:latest`, port 3000). The WebUI is reachable on your LAN from the start, so set an app password first. It mounts `/mnt/user/appdata` read-only at `/source`, so pick **This host** and a folder such as `/source/nextcloud` as the source; backups land in `/backups` (`/mnt/user/backups/lazybackup`). To restore in place, change that mount to Read/Write. For Docker volumes and container databases, either mount `/var/run/docker.sock` in the container (root-equivalent; use `docker exec` for container databases) or add the Unraid server itself over SSH ([why](./docker-volumes.md)).
- **TrueNAS SCALE** — Compose: [`deploy/truenas/compose.yml`](../deploy/truenas/compose.yml) (same mounts and loopback default as the root `docker-compose.yml`; set `BIND_ADDRESS=0.0.0.0` after setting a password to open it to your LAN).

## Manual install

```bash
git clone https://github.com/Ceneka/lazybackup.git
cd lazybackup
cp .env.example .env   # optional
bun install
bun run db:migrate
bun run dev        # development
# bun run build && bun run start   # production
```

Set `DATABASE_URL` if you want a custom SQLite path (default: `file:./data.db`). The database runs in WAL mode, so keep `data.db` together with any `-wal`/`-shm` files if you copy it yourself.

## Upgrade

LazyBackup snapshots the database itself before migrations when the app version changed:
`data.db.pre-<version>-<YYYYMMDD-HHmmss>.db` next to the database, owner-only, newest 3 by date kept. If the copy cannot be made (usually a full disk) the upgrade stops before it changes anything. If you also copy it manually, include `data.db` plus any `-wal`/`-shm`. Then pull the new image:

```bash
docker compose pull && docker compose up -d      # or: docker pull ghcr.io/ceneka/lazybackup:vX.Y.Z
```

Migrations run automatically at startup; there is no manual migration step. If startup fails, no
scheduled backup runs: the container turns `unhealthy`, `/api/health` answers `503`, the reason is in
`docker compose logs lazybackup`, and the [failure webhook](./notifications.md#startup-failure-alert)
is sent if it can be. If you copied `docker-compose.yml` earlier, raise its `start_period` to `10m`
so that a long upgrade is not reported as a failure. See [Operations](./operations.md#update-and-roll-back)
for moving to another host and rolling back an update with the automatic `data.db.pre-…` snapshot.
 
### Coming from 0.3.x

Behavior changes worth knowing:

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

## Recover LazyBackup from an instance backup

On a **fresh install** (no backups, at most one friend), open `/recover`. It can take the archive
from four places:

- **Upload an archive** — pick a `.tar.gz` or `.tar.gz.age` file from this computer. It is streamed
  to the recovery folder next to `data.db` after checking free space, never held in memory.
- **From S3 storage** — type the endpoint, bucket, prefix and keys. Connection fields are used for
  this recovery only and are not saved. Tick **This storage is on my local network** for MinIO, a NAS
  or another LAN endpoint. LazyBackup lists `lazybackup-instance-*.tar.gz[.age]` files below the
  prefix, newest first (including one version folder down), then downloads the one you pick with
  progress and a Cancel button.
- **From a server (SSH)** — type host, port, user, password or private key, and the folder. Same
  listing and download, reusing the normal SSH host-key pinning.
- **From a friend** — paste the Bro Space recovery kit and fetch the archive from your friend's
  LazyBro (same as before, see [Bro Space](./bro-space.md#instance-recovery-kit)).

After download, enter the archive passphrase when the file ends in `.age` (plain `.tar.gz` archives
need none). LazyBackup checks the archive, decrypts it, refuses a wrong passphrase, a file that is
not an instance archive, a newer schema than this version or a damaged archive with a message saying
what to do, and stages only `data.db` (plus `-wal`/`-shm`) next to the live database. **Nothing
changes until you restart.** A failed attempt stages nothing.

The instance backup's page has a **Recovery sheet** button: a plain-text download (no secrets) with
where the archive is, the passphrase, storage keys and old app password you need, non-default
environment settings and the steps.

### Restore an instance by hand

The browser flow needs a working LazyBackup install. Without one, or to restore by hand, you need an
instance archive (`lazybackup-instance-<timestamp>.tar.gz[.age]`), its passphrase when it ends in
`.age`, and the [`age`](https://age-encryption.org) command. Download the archive from History while
the instance still works, or copy it from wherever the backup stores it.

```bash
mkdir restored && age -d lazybackup-instance-<timestamp>.tar.gz.age | tar -xz -C restored
# plain archive: tar -xzf lazybackup-instance-<timestamp>.tar.gz -C restored
```

With Docker Compose:

```bash
docker compose stop lazybackup       # stop LazyBackup before touching its data
docker compose run --rm --no-deps --entrypoint sh -v "$PWD/restored:/restored:ro" lazybackup -c '
  cd /app/data && mkdir -p old && mv data.db* old/
  cp /restored/data.db* . && chmod 600 data.db*'
docker compose start lazybackup
```

The same with `docker run` (no Compose file needed):

```bash
docker stop lazybackup
docker run --rm --volumes-from lazybackup --entrypoint sh \
  -v "$PWD/restored:/restored:ro" ghcr.io/ceneka/lazybackup:latest -c '
  cd /app/data && mkdir -p old && mv data.db* old/
  cp /restored/data.db* . && chmod 600 data.db*'
docker start lazybackup
```

If `/app/data` is a bind mount instead of a volume, replace `--volumes-from lazybackup` with the
same `-v` mount used when starting the container. Without Docker, stop LazyBackup and do the same in
the folder that holds `data.db`.

- **Move `data.db-wal` and `data.db-shm` away with the old `data.db`.** If they stay, SQLite applies
  them to the restored database, and the instance can come back empty or without its password.
- Keep the new files owned by the same user as the old ones.
- Keep the environment variables that differ from the defaults (use the **Recovery sheet** or
  [Configuration](./configuration.md)). Common ones are `ALLOW_PRIVATE_S3_ENDPOINTS=true`,
  `ALLOW_ARBITRARY_LOCAL_PATHS=true`, `AUTH_COOKIE_SECURE=true`, `AUTH_PUBLIC_URL`,
  `BACKUP_STORAGE_PATH` and `SSH_KEYS_PATH`.
- Log in with the **old** app password. Servers, backups, history, encryption keys and SSH keys saved
  in LazyBackup are all inside `data.db`. `age-vault.json` and `ssh-keys.json` in the archive are
  extra copies; you do not need to import them.
- SSH keys that LazyBackup only knew by file path are not in the archive. Put those files back yourself.
- Backups stored in `/backups` on the lost machine are not in the archive either. Backups on servers,
  S3 or a friend's disk can be restored as soon as the instance is back. Runs that happened after the
  instance archive was made are not in its History, see [Backups newer than the recovered
  records](#backups-newer-than-the-recovered-records).
- An archive made by an older LazyBackup does not mark itself as a copy. If the original instance may
  still be running, also create an empty `data.db.recovered` file next to `data.db` before starting, so
  the instance starts paused as described below.

### Schedules start paused

A recovered instance does not run schedules, retries, missed runs, linked copies, checks or retention
until you say so, because the original may still be running: two instances with the same backups write
to the same destinations, and each one deletes files the other needs. Every page shows a banner while
it is paused. You can restore and download files right away.

Once the original is off for good, press **Resume schedules** in the banner (or call
`POST /api/scheduler/resume` with `{"confirm":true}`, or MCP `resume_schedules`). **Run now** works
while paused, but it writes to the destination, so use it only when the original is off. Overdue
alerts keep working, so a forgotten pause is noticed. Upgrades and normal restarts never pause.

### Backups newer than the recovered records

Without versioning (older backups, or a backup where it is turned off), a database, volume, Git, encrypted or deduplicated backup keeps one file name. If
such a backup ran after the instance archive was made, the file at the destination is newer than the
record in the recovered History, and its checksum no longer matches. Restore and download then stop,
check the file by itself, and tell you which case it is:

- **Complete, but not the recorded file:** tick **Restore this newer file anyway** (download:
  **Download anyway**). Nobody can tell from here when it was made, with which settings, or whether
  LazyBackup wrote it, so restore to a new location first if you can. API:
  `"acceptChangedArtifact": true`, or `?acceptChanged=1` for a download.
- **Damaged, or encrypted with a key this instance does not have:** it is refused, also with the
  confirmation.

Only whole backups can be accepted this way, not selected files. A check of a deduplicated backup
reports the same difference as a problem until the backup runs again. To keep the gap small, schedule
the instance backup after your other backups.

The `/recover` page does this from the browser for an uploaded file, S3 storage, an SSH server or a Bro Space friend's archive.

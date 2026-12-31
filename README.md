# LazyBackup

[![CI](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml/badge.svg)](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml)
[![E2E](https://github.com/Ceneka/lazybackup/actions/workflows/e2e.yml/badge.svg)](https://github.com/Ceneka/lazybackup/actions/workflows/e2e.yml)
[![License: MIT](https://img.shields.io/github/license/Ceneka/lazybackup)](./LICENSE)
[![GHCR](https://img.shields.io/badge/GHCR-ceneka%2Flazybackup-blue)](https://github.com/Ceneka/lazybackup/pkgs/container/lazybackup)
[![Release](https://img.shields.io/github/v/release/Ceneka/lazybackup)](https://github.com/Ceneka/lazybackup/releases/latest)
[![Stars](https://img.shields.io/github/stars/Ceneka/lazybackup)](https://github.com/Ceneka/lazybackup/stargazers)

**Self-hosted backups with a web UI: pick a From, pick a To, set a schedule.**
Servers over SSH, Docker volumes, databases, Git repos and S3, with retention, encryption and one-click restore.

> "One of the best tools aimed at solving that problem that I've come across lately." — [XDA](https://www.xda-developers.com/tried-docker-backup-tool-and-it-solves-problem-been-ignoring-for-years/), November 2026

**Why not just rsync + cron?** You get the UI, schedules, retention, restore and encryption without maintaining a pile of scripts. See the [comparison](https://lazy.zic.ar/compare).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mockup-hero-dark.png">
  <img alt="LazyBackup dashboard in a browser window next to the history page on a phone" src="docs/screenshots/mockup-hero.png">
</picture>

Works on desktop and phone: the same web UI, installable from your home screen.

<details>
<summary>More screenshots</summary>

![LazyBackup on a phone: dashboard, a failed run with its real error, and Bro Space](docs/screenshots/mockup-phones.png)

![Dashboard](docs/screenshots/dashboard.png)

![Backup configurations](docs/screenshots/backups.png)

![History](docs/screenshots/history.png)

![Restore to a new location or in place](docs/screenshots/restore-dialog.png)

![Age encryption](docs/screenshots/encryption.png)

</details>

## What it backs up

| | |
|---|---|
| **From** | This host · any SSH server · S3-compatible storage · Git remote |
| **To** | This host · any SSH server · S3-compatible storage · a friend's disk ([Bro Space](./docs/bro-space.md)) |
| **What** | Folders · Docker volumes · database dumps · Git mirrors · LazyBackup itself |

Mix and match: server → server, local → S3, server → a friend's disk, and so on.

## Quick start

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

1. Open [http://localhost:3000](http://localhost:3000) and **set an app password**. After that, drop the `127.0.0.1:` prefix if you want to reach it from your LAN.
2. **Connections → Servers**: add a server with an SSH key and click *Test connection*.
3. **Backups → New**: pick From and To, choose what to back up, set a schedule.

**Database or Docker volumes on the same machine?** The image includes the Docker CLI, but no `pg_dump`/`mysqldump`. Pick one:
- **Mount the Docker socket (simplest):** add `-v /var/run/docker.sock:/var/run/docker.sock` to `docker run` (or uncomment it in `docker-compose.yml`). The socket gives control of the whole host, so only do this on an instance with an app password that is not reachable from the internet.
- **Add the host as an SSH server (no socket):** in step 2, use its LAN IP or the Docker bridge address (`172.17.0.1`), not `localhost`, which is the container.

For PostgreSQL/MySQL/MariaDB in containers, choose the Docker client (`docker exec`); it uses the container's own client tools.

**Back up a folder of this machine?** Mount it read-only and use the path inside the container: add `-v /srv/data:/source/data:ro` to the `docker run` command and pick `/source/data` as the source.

SSH keys can be generated in the app (Connections → Servers). To reuse existing keys, mount a dedicated folder read-only (`-v ./lazybackup-ssh:/root/.ssh:ro`), not your whole `~/.ssh`.

Docker Compose, Unraid, TrueNAS and installing from source are covered in the [install guide](./docs/install.md).
The image is multi-arch (`amd64`, `arm64`). `:latest` follows the
[latest release](https://github.com/Ceneka/lazybackup/releases/latest).

## Features

- **No agent, any direction.** Nothing to install on your servers: LazyBackup reaches them over SSH from one place. Either side can be this host, an SSH server, S3 (AWS, MinIO, R2, B2…) or a Bro Space peer, and Git remotes work as sources. Server → server transfers go direct over an ephemeral key, or relay through LazyBackup when the servers can't reach each other.
- **Docker volumes, databases and Git.** Named volumes, Postgres, MySQL, MariaDB and SQLite dumps (native client or `docker exec`) and Git mirrors. Volumes and dumps stream straight to LazyBackup over SSH, with no temp archive on the source (SQLite needs a short-lived snapshot there). Postgres dumps do not include owners/ACLs, roles or cluster globals; MySQL/MariaDB scheduled events are included when the user has the EVENT privilege (otherwise the run logs a warning with the GRANT needed).
- **Deduplicated storage that streams.** Each run stores only new content-defined chunks. It streams, so it needs no temporary archive, only about two 16 MiB packs of temp space, so a server with little free disk can still keep deduplicated backups. Folders, S3 prefixes and Git mirrors are incremental: only new or changed files are read. **Verify** checks the stored data in the background and on a schedule, and **Repair** saves what is still healthy so the next backup uploads the rest again ([trust model and comparison](./docs/dedup-trust.md)). Works with age encryption and on local, SSH, S3 and Bro Space destinations, and unencrypted backups can be rebuilt by hand with `jq`, `tail` and `head` ([recovery recipe](./docs/dedup.md#recovering-a-backup-without-lazybackup)).
- **Restore tests.** Optionally and on a schedule, restore a backup into a throwaway target and check it loads: database dumps load into a disposable Docker container, archives extract to a temp dir, SQLite runs `integrity_check`, Git runs `git fsck`. Never touches the real source, destination, database or volume; cleans up after itself and warns when a test cannot run here.
- **Linked copies (3-2-1).** After each successful run, copy its output to a second destination (local, SSH server, S3 or a friend's disk) with its own retention, history and restore. A failing copy never affects the parent.
- **Verified archives, safe restores.** Archives are stream-tested before encryption or upload; S3 uploads carry a SHA-256 checksum and files pushed over SSH are re-hashed on the destination. One-click restores from History go back to the source or onto another host: archives are verified in full before the target is touched, folders restore to a new location unless you confirm in place, and every restore runs in the background with a live log and Cancel. Plain path backups can optionally keep hard links, ACLs, xattrs and sparse files (`-H -A -X -S --numeric-ids`), failing instead of degrading if rsync lacks support; failed restores alert the failure webhook. **Browse files** on a path or volume run to search, download individual files or restore only selected files/folders ([selective restore](./docs/selective-restore.md)).
- **Encryption and Bro Space.** Optional [age](https://age-encryption.org) encryption with a key vault and recovery recipients. Swap encrypted backup space with a friend using [LazyBro](./bro/) or another LazyBackup; a `lbrk1.` recovery kit plus `/recover` can rebuild a lost instance from the friend's copy on a fresh install.
- **Built for agents.** An MCP server and API tokens (read only, read & write, or shell) let Claude, Cursor and other agents check status, validate and run backups.

Also included: per-backup bandwidth limit, cancel and run time limits, cron with timezone, versioned snapshots that hard-link unchanged files, count or GFS (daily/weekly/monthly) retention, failure webhooks (Discord, Telegram, ntfy, Slack…) and success pings, Prometheus metrics, and a phone-friendly UI you can install on your home screen.

[Full feature list →](./docs/features.md)

## Before you expose it

- A fresh instance has **no password**. Keep it on loopback or firewalled until you set one.
- Mount a **dedicated SSH key directory**, not your whole `~/.ssh`.
- A mounted Docker socket is **root on the host**.

Read the full [hardening checklist](./SECURITY.md#hardening-checklist) before putting it on the internet.

## Docs

[Install & upgrade](./docs/install.md) ·
[Usage](./docs/usage.md) ·
[Configuration](./docs/configuration.md) ·
[Operations](./docs/operations.md) ·
[Troubleshooting](./docs/troubleshooting.md) ·
[Security](./SECURITY.md) ·
[S3-compatible storage](./docs/s3.md) ·
[Docker volumes](./docs/docker-volumes.md) ·
[Deduplicated storage](./docs/dedup.md) ·
[Dedup trust model](./docs/dedup-trust.md) ·
[Bro Space](./docs/bro-space.md) ·
[MCP & API tokens](./docs/mcp.md) ·
[Notifications](./docs/notifications.md) ·
[API notes](./docs/api.md) ·
[Changelog](./CHANGELOG.md)

Website: [lazy.zic.ar](https://lazy.zic.ar)

## How AI is used

Most of the recent code is written by AI, mainly Claude, under the maintainer's direction. Those commits carry a `Co-Authored-By` line. The maintainer decides what gets built, tests it, and is responsible for what ships.

CI runs the unit tests before a release image is published. Every release also runs the [end-to-end suite](https://github.com/Ceneka/lb-test-suite), which is public: it starts real LazyBackup instances with SSH servers, S3, Docker, databases and a browser, runs backups, and compares what comes back byte for byte. [See the runs](https://github.com/Ceneka/lazybackup/actions/workflows/e2e.yml).

There has been no independent security audit, so read the [hardening checklist](./SECURITY.md#hardening-checklist), and test a restore before you rely on any backup. That applies to every backup tool.

LazyBackup itself does not send your data to any AI service. The MCP server only does something if you create a token and connect an agent.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Architecture notes for contributors and AI agents are in [AGENTS.md](./AGENTS.md).

## License

MIT. See [LICENSE](./LICENSE).

LazyBackup is free software, provided "as is", without warranty of any kind.
Keep more than one copy of important data, and test your restores.

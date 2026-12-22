# LazyBackup

[![CI](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml/badge.svg)](https://github.com/Ceneka/lazybackup/actions/workflows/ci.yml)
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

**Database or Docker volumes on the same machine?** The image has no Docker CLI and no `pg_dump`/`mysqldump`, so add the host itself as an SSH server in step 2 — its LAN IP or the Docker bridge address (`172.17.0.1`), not `localhost`, which is the container — and back up from that server.

SSH keys can be generated in the app (Connections → Servers). To reuse existing keys, mount a dedicated folder read-only (`-v ./lazybackup-ssh:/root/.ssh:ro`), not your whole `~/.ssh`.

Docker Compose, Unraid, TrueNAS and installing from source are covered in the [install guide](./docs/install.md).
The image is multi-arch (`amd64`, `arm64`). `:latest` follows the
[latest release](https://github.com/Ceneka/lazybackup/releases/latest).

## Features

- **Any direction.** Local, SSH servers, S3 (AWS, MinIO, R2, B2…), Git sources and Bro Space peers. Server → server transfers go direct over an ephemeral key, or relay through LazyBackup when the servers can't reach each other.
- **Docker volumes and databases.** Postgres, MySQL, MariaDB and SQLite dumps (native client or `docker exec`), streamed straight to LazyBackup over SSH.
- **Schedules and retention.** Cron with timezone support, versioned snapshots that hard-link unchanged files, count or smart daily/weekly/monthly (GFS) retention, and age-based cleanup.
- **Linked copies (3-2-1).** After each successful run, copy its output to a second destination — local, SSH server, S3 or a friend's disk — with its own retention, history and restore. A failing copy never affects the parent.
- **Verified archives.** Packed archives are stream-tested before encryption or upload; S3 uploads carry a SHA-256 checksum and are re-checked, and files pushed over SSH are re-hashed on the destination.
- **Deduplicated storage.** On by default for new backups (except folders to a local or SSH destination, which keep the hard-linked mirror), **Deduplicate storage** stores Docker volumes, database dumps, Git mirrors and folder backups (packed as `.tar.gz`) as content-defined chunks in `.lazybackup-chunks/`, so later runs write only new blocks — works with age encryption and for local, SSH, S3 and Bro Space destinations (not LazyBackup instance backups). Restore and download rebuild the original archive transparently (from Bro Space by recalling the needed packs from your friend); unencrypted backups can be reassembled with `jq` + `cat` without LazyBackup ([recovery recipe](./docs/dedup.md#recovering-a-backup-without-lazybackup)).
- **Bandwidth limit.** Optional per-backup cap in MB/s so a run does not saturate your upload link; restores are never throttled.
- **Cancel and time limits.** Stop a hung or unwanted run from History, or set an optional per-backup run time limit; cancelled runs fail cleanly without paging, and SSH keepalives fail a blackholed transfer instead of hanging.
- **Prometheus metrics.** `GET /api/metrics` exposes backup health (last run, failures, overdue, sizes) in Prometheus text format for alerting.
- **One-click restore.** Restore paths, volumes, databases and Git mirrors from History, back to the source or onto a different host — as a background job with live log, current phase, and cancel.
- **Encryption.** Optional [age](https://age-encryption.org) encryption with a key vault and recovery recipients.
- **Bro Space.** Swap encrypted backup space with a friend using [LazyBro](./bro/) or another LazyBackup.
- **Alerts and agents.** Failure webhooks (Discord, Telegram, ntfy, Slack…), Healthchecks-style success pings, and an MCP server for Claude, Cursor and other agents.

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
[Security](./SECURITY.md) ·
[Docker volumes](./docs/docker-volumes.md) ·
[Deduplicated storage](./docs/dedup.md) ·
[Bro Space](./docs/bro-space.md) ·
[MCP & API tokens](./docs/mcp.md) ·
[Notifications](./docs/notifications.md) ·
[API notes](./docs/api.md) ·
[Changelog](./CHANGELOG.md)

Website: [lazy.zic.ar](https://lazy.zic.ar)

## How AI is used

Most of the recent code is written by AI, mainly Claude, under the maintainer's direction. Those commits carry a `Co-Authored-By` line. The maintainer decides what gets built, tests it, and is responsible for what ships.

CI runs the test suite before a release image is published. There has been no independent security audit, so read the [hardening checklist](./SECURITY.md#hardening-checklist), and test a restore before you rely on any backup. That applies to every backup tool.

LazyBackup itself does not send your data to any AI service. The MCP server only does something if you create a token and connect an agent.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Architecture notes for contributors and AI agents are in [AGENTS.md](./AGENTS.md).

## License

MIT. See [LICENSE](./LICENSE).

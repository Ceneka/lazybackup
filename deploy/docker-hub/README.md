# LazyBackup

**Self-hosted backups with a web UI: pick a From, pick a To, set a schedule.**

Folders, Docker volumes, PostgreSQL / MySQL / MariaDB / SQLite databases and Git repositories, from this machine or any server over SSH, to local disks, other servers, S3-compatible storage or a friend's machine. With retention, encryption, deduplication, one-click restore and scheduled restore tests.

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
  ceneka/lazybackup:latest
```

Open http://localhost:3000 and set an app password. The command publishes the port on this machine only; after setting the password, drop `127.0.0.1:` to reach it from your network.

To back up folders of this machine, mount them too, for example `-v /srv:/source:ro`.

The image includes the Docker CLI but no PostgreSQL / MySQL client tools. For Docker volumes and databases in containers on this machine, either mount the Docker socket (`-v /var/run/docker.sock:/var/run/docker.sock`; this gives control of the whole host, so use it only with an app password and not exposed to the internet) and choose the Docker client (`docker exec`), or add it as an SSH server: see [Docker volumes](https://github.com/Ceneka/lazybackup/blob/main/docs/docker-volumes.md).

## Tags

- `latest`: the newest release
- `vX.Y.Z`: a fixed release ([release notes](https://github.com/Ceneka/lazybackup/releases))

Platforms: `linux/amd64` and `linux/arm64`. This is an exact copy of `ghcr.io/ceneka/lazybackup`, the main address.

## Links

[Website](https://lazy.zic.ar) · [Documentation](https://github.com/Ceneka/lazybackup/tree/main/docs) · [Source code](https://github.com/Ceneka/lazybackup) · [Report a problem](https://github.com/Ceneka/lazybackup/issues)

MIT license.

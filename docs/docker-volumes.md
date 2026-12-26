# Docker volumes

- Volume sources are a **source server** (SSH) **or this host**. Either way LazyBackup runs the `docker` CLI there (`docker volume inspect`, then an `alpine` helper), so the machine that owns the volume needs Docker and a user allowed to use it (`docker` group or root).
- **The official image does not include the Docker CLI.** Mounting `/var/run/docker.sock` alone is not enough; with only the socket you get `docker: not found`. To back up volumes that live on the **same machine** as a Docker-deployed LazyBackup, pick one:
  1. **Add the host as a Server (recommended).** Connections → Servers → add this machine over SSH with a key, then use it as the backup source like any VPS. Volumes stream over SSH and the app container needs no socket. From inside the container, reach the host with its LAN IP, or add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service and use `host.docker.internal`. Put the key's public half in the host user's `~/.ssh/authorized_keys`; that user must be able to run `docker`.
  2. **Custom image + socket.** Extend the official image with the Docker CLI and mount the socket (root-equivalent on the host — see the [hardening checklist](../SECURITY.md#hardening-checklist)):
     ```dockerfile
     FROM ghcr.io/ceneka/lazybackup:latest
     RUN apk add --no-cache docker-cli
     ```
     ```yaml
     volumes:
       - /var/run/docker.sock:/var/run/docker.sock
     ```
  3. **[Manual install](./install.md#manual-install) with Bun** on the host. LazyBackup then uses the host's own `docker` CLI; the user running it needs Docker access.
- Packing uses a temporary `alpine` helper container; the host must be able to pull/run that image. The volume is inspected first, so a typo fails the run instead of backing up an auto-created empty volume. `tar` writes to stdout and the archive is streamed straight to the LazyBackup host (over SSH for a source server, via the local Docker CLI otherwise), so **no temporary archive is written on the source** — a VPS whose `/tmp` is a small tmpfs or nearly full can still back up a large volume. On LazyBackup, an unencrypted **local** destination receives the stream in place (`.<name>.<random>.partial`, renamed on success, removed on failure), so it is not copied through `/tmp`; S3, peer, SSH and encrypted destinations need free space for the staged archive in the host's `os.tmpdir()`. Restore validates members in streaming (large volumes are not capped at 500 000 entries) and streams the stored archive into `tar xzf -`; it deletes nothing from the volume before extracting, and a mid-stream failure leaves a partially restored volume (re-run the restore).
- Live database volumes can be inconsistent if written during backup — prefer the **database** source type for logical dumps, or stop the service first via pre-backup commands when you need a consistent filesystem snapshot.

## Empty volumes

Before packing, a short read-only helper container looks for one file in the volume. If there is none but an earlier successful run had files (for example after `docker compose down -v`), the run fails without touching the destination. Turn on **Allow empty source** if the volume can really be empty.

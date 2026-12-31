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
- Packing uses a temporary `alpine` helper container; the host must be able to pull/run that image. The volume is inspected first, so a typo fails the run instead of backing up an auto-created empty volume. `tar` writes to stdout and the archive is streamed straight to the LazyBackup host (over SSH for a source server, via the local Docker CLI otherwise), so **no temporary archive is written on the source** — a VPS whose `/tmp` is a small tmpfs or nearly full can still back up a large volume. On LazyBackup, an unencrypted **local** destination receives the stream in place (`.<name>.<random>.partial`, renamed on success, removed on failure), so it is not copied through `/tmp`; S3, peer, SSH and encrypted destinations need free space for the staged archive in the host's `os.tmpdir()`. Restore validates members in streaming (large volumes are not capped at 500 000 entries) and streams the stored archive into `tar xzf -`; it deletes nothing from the volume before extracting, and a mid-stream failure leaves a partially restored volume (fix the cause and restore again, into a new volume to start clean).
- Files that vanish while a live volume is packed are listed as warnings (first 20) and the run succeeds; any other `tar` error fails it.
- Symlinks in a volume may point anywhere, including absolute paths: the container that uses the volume resolves them. A restore refuses an archive in which a member would be written *through* an archived symlink, or a hard link leaves the volume.
- Before a restore writes anything it compares the archive with an existing volume. A path that is a folder on one side and not on the other (a symlink counts as "not a folder") stops the restore with the volume unchanged: remove the listed paths, or restore into a new volume. Running containers that use the volume are named in the restore log; stop them first.
- Owners with a uid or gid above 16777215 (common on OpenShift or with Active Directory) are set in a second pass after extraction, because the helper's `tar` cuts them. If that pass fails, the restore fails and says that the data is there without its owners.
- Live database volumes can be inconsistent if written during backup — prefer the **database** source type for logical dumps, or stop the service in pre-backup commands and start it again in post-backup commands (and on-failure commands, which also run with `LB_STATUS=cancelled` if you cancel after pre-backup commands started) when you need a consistent filesystem snapshot.

## Empty volumes

Before packing, a short read-only helper container looks for one file in the volume. If there is none but an earlier successful run had files (for example after `docker compose down -v`), the run fails without touching the destination. Turn on **Allow empty source** if the volume can really be empty.

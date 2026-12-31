# Operations

## Move to another host

Stop LazyBackup on the old host first: two running instances with the same
backups would write to the same destinations. Then copy everything it needs:
its database (with `data.db-wal`/`data.db-shm`), the backup folders it stores
locally, and any SSH key files you mounted into the container.

On the old host, in the folder with your `docker-compose.yml`:

```bash
docker compose stop lazybackup
docker compose cp lazybackup:/app/data ./lazybackup-data
cp -a ./backups ./lazybackup-data-backups
cp -a ./lazybackup-ssh ./lazybackup-data-ssh
```

If you use a host bind mount for the database or changed `SSH_KEYS_PATH`, copy
those folders instead. Set `.env` values such as `BACKUP_STORAGE_PATH`,
`SSH_KEYS_PATH`, `BIND_ADDRESS` and `AUTH_COOKIE_SECURE` on the new host too.
Age keys, servers, backup configurations, history and SSH keys stored in the
UI are all inside `data.db`; key files on disk are in the SSH key folder.

On the new host, install Docker, put your `docker-compose.yml` (and `.env`)
there, copy the three folders next to it and fill the database volume:

```bash
mkdir -p /opt/lazybackup && cd /opt/lazybackup
cp /path/to/docker-compose.yml .
cp /path/to/lazybackup-data ./lazybackup-data
cp -a /path/to/lazybackup-data-backups ./backups
cp -a /path/to/lazybackup-data-ssh ./lazybackup-ssh
docker compose run --rm --no-deps --entrypoint sh -v "$PWD/lazybackup-data:/from:ro" lazybackup -c 'cp -a /from/. /app/data/ && chmod 600 /app/data/data.db*'
docker compose up -d
curl -fsS http://127.0.0.1:3000/api/health
```

If Compose uses another project name or the volume is a host bind mount, copy
the files into that volume or folder the same way. Keep the container paths of
local destinations the same (the compose file mounts them at `/backups`); if a
backup's destination path is different on the new host, edit the backup and save
it with the new path. S3 profiles and Bro Space peers need no data copied — only
this instance's database and keys.

Update the old address (DNS, reverse proxy, bookmarks), then check a connection
and run a small backup. Remove the old container only after the new host works.

## Update and roll back

Update by changing the image tag (or keeping `:latest`) in `docker-compose.yml`
and recreating the container:

```bash
docker compose up -d
curl -fsS http://127.0.0.1:3000/api/health
```

Compose downloads the image if needed. Migrations run automatically at startup.
Watch the start with `docker compose logs -f lazybackup`; if startup fails the
container stays unhealthy and `/api/health` answers `503`. For a manual install,
update the checkout, install dependencies, run the database migration and
restart the process.

Before migrations run on a version change, LazyBackup writes a consistent
snapshot next to the database: `data.db.pre-<version>-<YYYYMMDD-HHmmss>.db`,
owner-only, keeping the newest 3 by date. If the snapshot cannot be written, the
upgrade stops before changing anything.

### Roll back an update

1. Stop the container and set `image:` in `docker-compose.yml` back to the
   previous release tag, for example `ghcr.io/ceneka/lazybackup:v0.12.0`.
2. List the snapshots:

   ```bash
   docker compose run --rm --no-deps --entrypoint sh lazybackup -c 'ls -lt /app/data/data.db.pre-*'
   ```

3. Put the snapshot you want back in place (replace the file name with yours).
   Move `data.db` and its WAL/SHM files away together, never leave the old
   `-wal`/`-shm` next to the restored database:

   ```bash
   docker compose run --rm --no-deps --entrypoint sh lazybackup -c '
   cd /app/data
   mkdir -p old
   mv data.db old/
   mv data.db-wal old/ 2>/dev/null || true
   mv data.db-shm old/ 2>/dev/null || true
   mv data.db-journal old/ 2>/dev/null || true
   cp data.db.pre-0.12.0-20261231-120000.db data.db
   chmod 600 data.db'
   ```

4. Start the previous version:

   ```bash
   docker compose up -d
   curl -fsS http://127.0.0.1:3000/api/health
   ```

Rolling back to a snapshot discards runs and settings made after that snapshot.
Backups written to non-versioned destinations after the snapshot are newer than
the restored records; restore and download will ask before using them (see
[Backups newer than the recovered records](./install.md#backups-newer-than-the-recovered-records)).

## Recover a backup with only an age key

This is for encrypted backups when LazyBackup itself (or its database) is gone
but you kept the exported age private key. A normal archive downloads as
`<archive>.tar.gz.age`, `<archive>.sql.gz.age` etc.; download it from History
before the instance is lost, or copy it from the destination (local folder,
SSH server, S3, a Bro Space friend's copy via LazyBro/LazyBackup).

1. In LazyBackup, open **Settings → Encryption** and use **Show private key**
   on the key that encrypted the backup (or **Download passphrase-protected
   copy** and decrypt that `.age` file with `age`). Save the identity line
   starting with `AGE-SECRET-KEY-1` in a file `key.txt` readable only by you.
2. Decrypt an archive with the [`age`](https://age-encryption.org) tool:

   ```bash
   age -d -i key.txt backup.tar.gz.age > backup.tar.gz
   tar tzf backup.tar.gz
   mkdir -p restored
   tar xzf backup.tar.gz -C restored
   ```

   For an encrypted database dump:

   ```bash
   age -d -i key.txt app.sql.gz.age | gunzip > app.sql
   ```

   A deduplicated backup is a manifest plus `.lazybackup-chunks/` packs and
   indexes, not one `.age` file. Rebuild it with the tested bash/jq/age recipe
   in [Recovering a backup without LazyBackup](./dedup.md#recovering-a-backup-without-lazybackup).

If you still have LazyBackup but its vault is empty, import `key.txt` under
Settings → Encryption → **Import existing identity** and restore from History
instead. Losing all keys means the ciphertext cannot be decrypted; keep the key
offline.

## Stop using LazyBackup and take your data out

Your backups are ordinary files and objects — there is no lock-in:

- **Local or SSH destinations:** ordinary folders, `.tar.gz`, `.sql.gz`,
  `.sqlite.gz` or `.age` files. Versioned folder backups are normal folders
  (hard links are used inside them; copy with `cp -a`, `rsync -aH` or `tar` to
  keep them intact). Copy `./backups` (or your `BACKUP_STORAGE_PATH` folder)
  anywhere. Encrypted files need the age key as described above.
- **S3 destinations:** the prefix contains the same files plus `.lazybackup-chunks/`
  and `*.chunks.json` when deduplication was on. Download the prefix with your
  S3 provider's console or CLI, including both of those, or copy individual
  artifacts from History before shutting down.
- **Bro Space:** the friend's disk holds encrypted copies. Download or restore
  what you need from History while this instance is running; if you no longer
  need them, remove the data from the friend's app or disconnect the friend.
- **LazyBackup's own data:** `data.db` is SQLite with settings, servers, backup
  configurations, history and the age vault; `ssh_known_hosts` and the cache
  folders sit next to it. Copy it out if you want to keep records or a copy of
  the vault:

```bash
docker compose stop lazybackup
docker compose cp lazybackup:/app/data ./lazybackup-data
docker compose down
```

Copy anything you still need from `./backups` and `./lazybackup-ssh` too. Then
remove the container and the data volume once nothing else needs them:

```bash
docker compose down -v
rm -rf ./lazybackup-data ./backups ./lazybackup-ssh
```

`docker compose down -v` deletes the named database volume and `rm -rf` deletes
the listed folders permanently. If Docker created the bind-mount folders as
root, run that last line with `sudo`. For a manual install, stop the process,
move away the database folder and backup destination folder, and remove the
service or startup entry.

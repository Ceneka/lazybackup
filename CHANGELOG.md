# Changelog

All notable user-facing changes to LazyBackup are listed here.
GitHub Releases should track **`v*`** tags (for example `v0.2.0`) and can paste
the matching section below. This file is the source of truth for
[lazy.zic.ar/changelog](https://lazy.zic.ar/changelog) (landing build generates
`landing/src/lib/changelog.ts` via `bun run sync-changelog`).

The format is inspired by [Keep a Changelog](https://keepachangelog.com/).
Versions before a formal `v*` tag are dated unreleased / pre-release notes.

## [Unreleased]

### Changed

- **The Compose file is private by default** — it now publishes the port on
  `127.0.0.1` only and mounts `./lazybackup-ssh` instead of your whole
  `~/.ssh`. **If you copy the new file over your old one**, set
  `BIND_ADDRESS=0.0.0.0` to keep access from your network and
  `SSH_KEYS_PATH=~/.ssh` to keep using those keys. Your current file keeps
  working as it is.
- **Database restores go to a new database by default** — named
  `<name>_restore_<date>`. Restoring over the original is still there, with its
  confirmation.
- **New backups keep 7 versions** — each run used to replace the last copy
  unless you turned versions on, so a file deleted or damaged by mistake was
  lost after the next run. New backups now keep the last 7 versions. Backups
  you already have do not change; Status names the ones that keep only one.
- **Status tells you what would really be lost** — it now warns about backups
  that keep a single restore point, copies that sit on the same machine as the
  original, a LazyBackup backup stored only on this host, backups that were not
  restored or restore-tested in 90 days, backups and copies whose latest run
  failed, however long ago, and missing failure alerts. A new installation
  without backups only shows tips.
- **Empty databases no longer replace a good backup** — if a database has no
  tables but an earlier backup had some, the run fails and alerts before it
  touches the destination. Turn on **Allow empty database** if that is expected.
- **Cancel starts your app again** — cancelling a run after its pre-backup
  commands started now runs the on-failure commands, with
  `LB_STATUS=cancelled`. A container stopped for the backup is no longer left
  stopped.
- **SQLite without the `sqlite3` tool** — the backup now uses `python3` when the
  server has it. If neither is there and the database has changes that are not
  in the main file yet, the run fails and says what to install. Before, it
  copied the file without those changes and reported success.

### Added

- **Create many backups at once** — pick several Docker volumes, or list the
  databases of a server and pick several, and get one backup for each. The list
  shows which ones already have a backup. API: `POST /api/backups/bulk`,
  `POST /api/backups/database/list`; MCP: `create_backups`, `list_databases`.
- **Stop containers during a backup** — LazyBackup stops the containers you
  choose, or every container that uses the volume, copies the data and starts
  them again, also when the run fails, is cancelled or LazyBackup itself
  crashes. If a container does not start, you get an alert. The form also warns
  when a volume belongs to a running database.
- **Recover a lost LazyBackup without a friend** — on a new installation,
  `/recover` restores your instance backup from an uploaded file, S3 storage or
  an SSH server. A **Recovery sheet** on the instance backup lists what you will
  need, without secrets.
- **Find backups in storage** — a backup's page can look for copies that History
  does not know, for example after a recovery, and import them so you can browse
  and restore them. Local, SSH and S3 destinations.
- **Restore a database on another server** — type the new host, user and
  password, test the connection, and let LazyBackup create the database if it is
  missing.
- **Better alerts** — alerts name the server, the source and the destination,
  and link to the run. Add more channels, including **email**, choose the events
  for each one, and get alerts for runs that finished with warnings. A backup
  can have its own success ping, and pings are tried again when they fail. The
  test button shows the real error.
- **Lost password** — `docker exec -it lazybackup bun reset-password.js` removes
  it. New guides: troubleshooting, moving to another host, going back to an
  older version, and leaving LazyBackup.
- **Storage on your local network** — a checkbox on the S3 profile, instead of
  an environment variable, for MinIO or a NAS at a private address.
- **Run again** on failed runs, and the run log is open by default.
- **Docker on this host works with the official image** — the image now includes
  the Docker command. Mount `/var/run/docker.sock` to back up volumes and
  database containers of the same machine, or keep using the machine as a
  server over SSH. The socket is never mounted for you, because it gives control
  of the whole host.
- **Warnings about folders inside the container** — when LazyBackup runs in
  Docker, the form, Validate and the restore window explain that "this host"
  is the container, and warn when files would be written where a container
  update deletes them.
- **Download a LazyBackup backup from History** — the archive you need to
  recover the instance now has a Download button.
- **Warning for a LazyBackup backup kept on the same host** — the form tells you
  that it would be lost together with the machine.

### Fixed

- **Old commands came back** — commands, excludes and "allow empty source" of a
  backup stayed hidden after you changed its source type, and ran again when you
  changed it back. They are now cleared.
- **Wrong error when a database cannot be reached** — a restore said the
  connection was lost while committing. It now says that nothing was changed, and
  what to run when the user or the database is missing.
- **Honest message for Hetzner Storage Box and rsync.net** — they give SSH
  without a full shell, which LazyBackup cannot use directly yet. It now says so
  and explains how to use them through a mounted folder, instead of asking you
  to install rsync.
- **Clearer encryption messages** when there is no encryption key yet.
- **Database recipe** — picking a container replaced the server but kept the
  example user and database, so the first backup could save the empty
  `postgres` database. It now uses the values of the container you pick.
- **Unchanged files were read again on every run** — deduplicated backups from a
  server re-sent every file whose owner has no name on that server, which is
  common in Docker folders.

## [0.12.0] - 2026-12-30

### Added

- **Only some folders** — a folder backup can now store just the folders you
  choose. Under the source, open **Only some folders…** and write one per line,
  for example `files` and `public`; everything else is skipped, so there is no
  need to exclude each neighbour. If one of them is missing, the run fails and
  alerts before it touches the destination.
- **Group the backup list** — the Backups page can group by source or by
  destination and show compact rows instead of cards. Groups fold, and their
  title still shows failed, running and overdue backups. Your browser remembers
  the choice; nothing changes until you pick one.
- **Run history at a glance** — every backup in the list shows one bar for each
  of its last 30 runs: green for success, amber for success with warnings,
  cancelled or fixed by a retry, red for failed, and blue for running or waiting
  for a friend. Click a bar to open that run.
- **Backups that finished with warnings** — the run page now shows them at the
  top, for example files that changed while they were read or a cleanup that
  failed. Runs already in History are marked too.
- **Browse files from the backup page** — opens the latest run that still has
  its files, without looking for it in History.

### Fixed

- **Exclude patterns with `+`** — a deduplicated backup from a server failed
  when a skipped folder could not be read by the backup user, because the
  listing still entered it. Skipped folders are no longer read.
- **Runs replaced by a newer one** — the run page said "artifact removed by
  retention". It now gives the real reason and links to the latest run that can
  be opened.
- **Browse files without `DATABASE_URL`** — the file list stayed at "Indexing
  archive…" forever on an instance that runs on the default database location.

### Changed

- **Deduplicate storage help** — now says that you can still browse, download
  and restore single files in LazyBackup, and that only the destination disk
  shows data blocks instead of your folders.

## [0.11.1] - 2026-12-29

### Added

- **Docker Hub** — the image is also available as `ceneka/lazybackup`. It is an
  exact copy; `ghcr.io/ceneka/lazybackup` is still the main address.

### Changed

- **Unraid template** — `appdata` is now mounted read-only at `/source`, so it
  can be backed up right after installing. SSH keys are optional, and there are
  new settings for a temp folder and for S3 storage on your LAN.
- **Public end-to-end tests** — the [test suite](https://github.com/Ceneka/lb-test-suite)
  that backs up and restores against real servers, databases and S3 storage is
  now public, and it runs on every release.
- **Warranty notice** — the README, the website and **Settings → About** now say
  that LazyBackup is provided "as is", without warranty, as its MIT license
  already did.

### Fixed

- **NixOS servers** — LazyBackup now finds `rsync`, `docker` and database tools
  on servers that keep them outside the usual folders, such as NixOS. Before,
  folder backups from those servers used a slower method and Docker sources
  failed. Folders in the server's own `PATH` are now searched too.
- **Backups sharing a destination** — two S3 profiles or two server entries for
  the same place now count as the same destination, so a new backup cannot reuse
  the folder of another one. If you already have two backups there, neither
  deletes the versions of the other.
- **Mirror deletes** — a folder backup with *Remove files at destination that were
  deleted at source* no longer deletes another backup stored inside its destination.
- **Sources with only outside links** — a folder where only links pointing
  outside it are left now counts as empty: the run fails and alerts instead of
  emptying the mirror.
- **Timezone changes** — versions are ordered by when they really ran. Moving the
  timezone west could make retention delete the newest ones.
- **New recovery keys** — after a key change, unchanged encrypted backups on S3
  and Bro Space are uploaded again, so the new key can open them. Before, that
  took up to 7 days. The first run after this update uploads them once.
- **Docker volume restore** — owners with a uid or gid above 16777215 are
  restored correctly.
- **Git restore** — restoring over an existing mirror replaces it whole instead
  of mixing the branches of both. If the restore fails, the old mirror stays.

## [0.11.0] - 2026-12-28

This release follows an audit of everything that could lose a backup or stop one
from being restored, and fixes about 85 problems. The ones you may have met are
under Fixed. Some backups that used to pass can now fail: read **Check these
after upgrading** under Changed.

### Added

- **Protection against empty sources** — when a folder, S3 prefix or Docker
  volume suddenly has no files but earlier runs had some (usually a disk that is
  not mounted), the run fails and alerts before it touches the destination, so
  good versions are not rotated away. Turn on **Allow empty source** for a
  source that can really be empty. LazyBro does the same for your friend's own
  folders.
- **Failure alerts are resent until they arrive** — alerts that could not be
  sent are stored and retried for up to 3 days, also after a restart. Runs
  interrupted by a restart now alert or retry too, and a run that seems stuck is
  reported once.
- **A failed startup is reported** — `/api/health` answers 503, the container
  turns unhealthy, **Status** shows the reason and the failure webhook receives
  `instance.startup_failed`. Before, it looked healthy while no backup ran.
- **A recovered instance starts paused** — an instance restored from its own
  backup runs no schedules or retention until you press **Resume schedules**, so
  it cannot delete what the original still writes. It can also restore backups
  newer than its own records after you confirm. See
  [Install and upgrade](./docs/install.md).
- **API reference and OpenAPI spec** — every endpoint is now documented, with
  who may call it, its fields and curl examples: see
  [API reference](docs/api-reference.md) and the quick start in
  [HTTP API](docs/api.md). Your instance serves the spec at
  `GET /api/openapi.json` for client generators and API tools.
- **MCP covers much more** — agents can now manage S3 profiles, Git
  repositories and SSH keys, follow restores and restore tests, read storage
  totals, statistics and settings, delete history runs, and list the Docker
  volumes and containers of the LazyBackup host itself. `get_backup_schema`
  tells an agent every field a backup accepts. Full list in
  [MCP and API tokens](docs/mcp.md).

### Fixed

- **Retention could remove good versions** — leftovers of failed runs counted as
  versions and pushed out complete ones. Only completed versions count now, and
  leftovers are cleaned up. Age-based cleanup never deletes a file the source
  still has.
- **Delete files removed at the source** could erase older versions, archives or
  deduplicated data of the same backup in that folder. They are now kept and
  named in the run log.
- **Some backups looked fine but were incomplete** — an exclude with the name of
  the source folder emptied encrypted archives, a source folder that is a
  symlink was not followed by deduplicated backups, and a missing or empty
  SQLite file could end as a successful run.
- **Folder copies to servers without rsync** landed one level too deep. They now
  travel as one tar stream; copies stored by older versions still restore
  correctly.
- **Interrupted database restores** — PostgreSQL restores commit only after the
  whole dump was read, MySQL and MariaDB dumps are checked before anything is
  loaded, and an error says whether the target is unchanged or partly restored.
  Restoring to MySQL 8 from recent MariaDB clients works (error 2026).
- **Archives that would not restore** — backslashes in names, unusual links,
  very long names and read-only folders restore correctly.
- **A failed upload could damage the previous archive** — archives now land under
  a temporary name, are verified and only then renamed.
- **Deleted files came back from plain S3 folders** — each run records which
  files belong to it, and restores use that list.
- **Damaged Git mirrors** — the cached mirror is checked on every run and cloned
  again when it is damaged.
- **Long runs were treated as dead after 6 hours** — a run now counts as active
  for as long as it is really running.
- **Bro Space** — the last version your friend really holds is kept until a newer
  one arrives, nothing is reused after a new pairing until your friend's app
  confirms it, and large backlogs no longer stop the sync. LazyBro restores
  folders with file names the system cannot store.
- **Encryption keys still in use cannot be deleted by accident** — the
  confirmation lists the backups that need the key.
- **Interrupted upgrades** — a crash at any point of a database upgrade no longer
  loses data, and an upgrade stops before changing anything when the safety copy
  cannot be made.
- **MCP `update_backup` could turn settings off** — fields the agent left out,
  such as encryption, versioning or retention, went back to their defaults. They
  now keep their value. If an agent has edited your backups over MCP, check that
  encryption and versioning are still set as you want.
- MCP `get_history` returned the beginning of a long log instead of the end,
  where the error is. It now returns the end and can page through the rest.
- Clicking the text on a backup or connection card now opens it; before, only
  the empty space around the text did.
- The phone menu no longer opens with **Logout** focused, so pressing Enter
  does not sign you out.

### Security

- **Next.js 15.5.31** — includes upstream fixes, among them a denial of service
  through HEAD requests to streaming endpoints. `ws` and other indirect
  dependencies were updated for published denial-of-service advisories.

### Changed

- **Check these after upgrading** — some backups that used to pass can now fail,
  or store something different, because the old result was wrong:
  - Exclude patterns mean the same as in rsync everywhere. Docker volume
    excludes such as `/cache` or `cache/` now take effect.
  - A folder backup to S3 fails at the end, after uploading everything else,
    when a file cannot be stored, and lists the files.
  - Archive backups without versioning need room for the old and the new archive
    during a run.
  - Unchanged archives on S3 are uploaded once more on the first run.
  - If you use your own `docker-compose.yml`, raise the health check's
    `start_period` to `10m` so a long upgrade is not reported as a failure.
- **Cleaner interface on phones and desktop** — every screen was reworked with
  the same spacing, controls, badges and alerts in light and dark. Phone pages
  are shorter, with bigger tap targets; the history table shows one line per
  run; the backup form has titled sections and an always-visible Save bar; and
  Settings is split into smaller cards.
- **More warnings about what a dump leaves out** — database dumps report events,
  triggers and routines the user cannot read, and restore tests fail when
  objects seen during the backup are missing.
- **Overdue counts from the last successful run** — failed runs no longer hide an
  overdue backup, and schedules such as weekdays only are measured correctly.
- Updating a server, S3 profile or Git repository through the API only changes
  the fields you send. Leaving out the SSH port used to reset it to 22, and
  leaving out the S3 region or path style reset those too.
- `DELETE /api/backups/:id` and `POST /api/backups/:id/run` return 404 for a
  backup that does not exist.
- **Dependencies** — minor updates to the AWS S3 SDK, the MCP server, Radix UI
  and others, and version 5 of the scheduler library (`cron`), checked to
  produce the same run times.

## [0.10.0] - 2026-12-22

### Added

- **Restore tests** — prove that a backup restores, by hand or on a schedule
  per backup. A test restores the latest run into something disposable (a
  temporary Docker container without network for databases, a temp folder for
  files, volumes, Git and SQLite), checks the result and cleans up; it never
  touches your data. A failed test sends one `backup.restore_test_failed`
  webhook; when the test cannot run (no Docker, no space, a missing image) it
  is reported as **unavailable**, not as a damaged backup. Also in the API and
  MCP (`test_restore`). Not available for Bro Space destinations.
- **Browse files and restore only what you need** — open **Browse files** on a
  folder or Docker volume run in History to explore, search, download files, or
  restore only the selected ones. Nothing else in the target is changed or
  deleted. Works with local, SSH, S3 and Bro Space destinations, including
  deduplicated and encrypted backups. See
  [Browse files and selective restore](./docs/selective-restore.md).
- **Verify and repair deduplicated storage** — a quick check confirms that
  every chunk is where it should be; a deep check reads and verifies all of
  them. Quick checks run weekly by default, deep checks are opt-in, and new
  problems send the failure webhook once and mark the affected runs
  **Damaged**. **Repair** saves the healthy chunks so the next backup uploads
  the missing ones again. On Bro Space your friend's app checks its own disk
  and needs this version too. See the [trust model](./docs/dedup-trust.md).
- **Preserve all file metadata** — an optional setting for plain folder backups
  between local and SSH endpoints that keeps hard links, ACLs, extended
  attributes, sparse files and numeric owners. **Validate** says when rsync on
  either side cannot do it. Not compatible with deduplication or encryption.
- **Failed restore alerts** — the failure webhook also sends `restore.failed`,
  including for a restore interrupted by a restart. Cancelled restores stay
  silent.
- **MySQL and MariaDB scheduled events** — dumps include them when the user has
  the `EVENT` privilege; without it the dump still runs and the log says which
  `GRANT` is missing.

### Fixed

- **Restoring a folder backup whose source was a single file** — it failed with
  rsync `Not a directory`; the file now lands on the exact target path.
- **Chunk cleanup could copy a corrupt chunk into a new pack** — chunks are now
  verified before they are moved, and a damaged one stops the repack with the
  old packs untouched. Run a deep **Verify** to check existing backups.
- **Truncated uploads are caught before a run succeeds** — deduplicated uploads
  to S3 and SSH destinations are checked for size, and for SHA-256 when the
  server has the tools.
- **A killed restore left a hidden folder next to its target** — the
  half-extracted `.<name>.lazybackup-restore-*` folder is removed at the next
  start (targets on this host).

### Security

- **Database contents no longer end up in run logs** — a native PostgreSQL,
  MySQL or MariaDB dump of a database backed up directly from the LazyBackup
  host copied the dump itself into the run log. Anyone who could open History
  could read it, including `read_only` API tokens. Remote servers,
  `docker exec` dumps and SQLite were not affected. Upgrading also removes the
  data from logs already stored. Snapshots of the old database
  (`data.db.pre-*`) and earlier instance backups may still contain it; delete
  the ones you do not need.

### Changed

- **Deduplicated backups and restores need almost no temp space** — databases,
  Docker volumes, Git mirrors and folders stream straight into the chunk store
  and back out of it, so `/tmp` needs room for a couple of ~16 MiB packs instead
  of the whole archive. Every restore verifies the complete backup before it
  touches the target. When `/tmp` clearly has room the faster staged mode is
  used; `DEDUP_ARCHIVE_STAGING=stream|stage` forces one.
- **Incremental deduplicated backups from S3 and Git** — only new or changed
  objects and pack files are read. The first run of each deduplicated Git, S3
  and folder backup after upgrading reads everything once.
- **Less traffic and memory on large deduplicated destinations** — pack indexes
  and manifests on S3 and SSH are cached locally and downloaded once
  (`DEDUP_INDEX_CACHE=off` disables it), and chunk lists use a fraction of the
  memory, so folders with millions of files stay incremental.
- **Runs that cannot fit no longer start** — when a whole archive has to be
  written on this host and the disk has less free space than the last one
  needed, the run stops before touching anything and says which disk and how to
  fix it. `DISK_PREFLIGHT=warn` keeps the old warning. Low-space warnings now
  match what each run really writes.
- **Smaller, faster LazyBro binaries** — compiled ahead of time with Bun 1.5
  (Linux x64 drops from ~105 MiB to ~57 MiB). They no longer read a `.env` file
  from the folder they start in; set `LAZYBRO_*` variables in the environment.
- **Tested instructions to restore an instance** — the docs now cover the Bro
  Space recovery kit (`/recover`) and a step-by-step manual restore. The old
  manual steps could bring the instance back empty. They also list what a
  PostgreSQL dump leaves out (owners, privileges, roles) and the extra
  privileges MySQL 8 needs.

## [0.9.1] - 2026-12-19

### Added

- **Warning for native database dumps on this host** — the backup form now
  explains that the official image ships without `pg_dump`/`mysqldump`, and
  suggests adding the machine as an SSH server (its LAN IP or `172.17.0.1`, not
  `localhost`) and using it as the source.

### Fixed

- **Server path backups without rsync on the source** (SCP fallback) no longer
  fail with a misleading "No files to copy, skipping backup". A source folder
  the SSH user cannot enter or list now fails with the remote error, the path
  and the SSH user (for example `Cannot list source path /home/jan/site on
  Webserver (SSH user deploy): … Permission denied`). A folder with no regular
  files explains that the fallback copies regular files only (no symlinks or
  empty folders) and suggests installing rsync on the source
  ([#100](https://github.com/Ceneka/lazybackup/discussions/100)).
- **Validate** now checks that a server source path is readable by the
  server's SSH user, not just that it exists, and expands `~/…` like the
  transfer does.
- **SCP fallback no longer floods the source's sshd** — the rsync-less pull
  copied every file at once, one SSH connection each, so `MaxStartups` and
  OpenSSH 9.8+ `PerSourcePenalties` reset the connections and blocked this
  host for a while (`kex_exchange_identification: Connection reset by peer`).
  It now copies at most 4 files at a time and stops at the first error.

### Changed

- **Incremental deduplicated folder backups** — deduplicated path backups from
  this host or an SSH source now read only new or changed files and stream them
  into the chunk store, with no temporary copy of the folder and no temporary
  archive. SSH sources need GNU find and GNU tar; otherwise the run says so and
  uses the previous full transfer.
- **Deduplicated storage is on by default for new backups** — Docker volumes, database dumps, Git mirrors and anything landing on S3 or Bro Space now start with **Deduplicate storage** ticked. Folders backed up to a local or SSH destination keep the browsable hard-linked mirror (dedup stays off there unless you tick it). Existing backups are unchanged, and API/MCP creates that omit `enableDedup` follow the same default.
- **Dependencies** — minor and patch updates to the AWS S3 SDK, the MCP server
  SDK, SimpleWebAuthn, lucide-react and LazyBro/landing packages.

## [0.9.0] - 2026-12-17

### Added

- **Deduplicated storage** — an optional **Deduplicate storage** checkbox per
  backup (`enableDedup`) for local, SSH, S3 and Bro Space destinations. Docker
  volumes, database dumps, Git mirrors and path backups (packed as `.tar.gz`
  instead of a browsable mirror) are split into content-defined chunks stored
  once in ~16 MiB packs under `<destination>/.lazybackup-chunks/`, so later
  runs write only new blocks plus a small `<archive>.chunks.json` manifest.
  Works with age encryption (chunks and indexes are encrypted); restore and
  download rebuild the original archive transparently, unreferenced packs are
  garbage-collected and sparse packs repacked after retention, and unencrypted
  backups can be reassembled by hand with a tested recipe (see
  [Deduplicated storage](./docs/dedup.md)). Bro Space runs count as delivered
  once every pack is ACKed and restore by recalling whole packs. Not available
  for LazyBackup instance backups.
- **Restore cancel & live progress** — restores run as background jobs with a
  live log and current phase, shown in the restore dialog and on History (also
  for running backups) through `run.progress` SSE events. Cancel a running
  restore from the dialog, History, `POST /api/restores/:id/cancel` or the MCP
  `cancel_restore` tool; it ends failed with `Cancelled by user` and the log
  warns the target may be partially modified.
- **Overdue backup alerts** — the failure webhook also sends a
  `backup.overdue` alert once per overdue stretch when a scheduled backup stops
  running (same rule as the overdue badge), checked every 10 minutes and silent
  without a webhook URL. Toggle **Alert when a backup is overdue** under
  Settings → Notifications (on by default).
- **Audit log viewer** — Settings → Security shows the audit trail (when,
  actor, action, result, detail) with an action filter and **Load more**
  paging, backed by a browser-session-only `GET /api/audit`.
- **Storage for remote destinations** — each backup's storage card now covers
  SSH, S3 and Bro Space destinations too, estimated from run history (and
  measured packs for deduplicated backups, with unique vs logical bytes). The
  summary is cached per backup for 5 minutes; **Refresh** re-measures.

### Fixed

- **Retries survive restarts** — pending automatic retries are persisted and
  re-armed on startup instead of being lost: future retries keep their time,
  overdue ones run shortly after boot through the run queue, and chains older
  than 24 hours or no longer retryable resolve with one failure webhook.
- **Retention failures are always logged** — a failed version/file cleanup no
  longer fails a run whose artifact already landed (a retry would land another
  copy) and is never swallowed silently: every backend logs
  `Retention failed: <reason>` in the run log.
- **S3 uploads honor excludes** — exclude patterns now apply to local → S3
  directory uploads.
- **Cancel reaches remote pre-backup commands** — cancelling a run or hitting
  its time limit also stops a pre-backup command still running over SSH.
- **Restore records are maintained** — the history janitor prunes old finished
  restore attempts (keeping running ones and each backup's latest successful
  restore) and trims their old logs like run logs.
- **Git runs ignore the host's Git environment** — `GIT_DIR` and similar
  variables inherited by the app no longer redirect LazyBackup's Git commands.
- **Concurrency and responsiveness** — backup/restore locks are shared across
  module copies so the same config can't run twice, and SSH key validation no
  longer blocks the server while `ssh-keygen` runs.

### Changed

- **Restores are asynchronous by default** — `POST /api/history/:id/restore`
  validates synchronously and returns `202 { restoreId, status: "running" }`;
  follow it with `GET /api/restores/:id` or SSE. Pass `?wait=1` (or
  `wait: true`) for the previous synchronous response; MCP `restore_history`
  still waits unless `wait: false` is passed.
- **Persistent Git mirrors** — Git backups keep one bare mirror per repository
  on the host and fetch incrementally, so runs are faster and deduplicate well;
  deleting a repo or changing its URL removes the cached mirror.
- **Performance** — packed archives are hashed and self-tested in the same pass
  that writes them, S3 clients are reused and version listings avoid N+1
  requests, the dashboard aggregates daily totals in SQL, and Bro Space peer
  usage uses incremental counters instead of walking the store on every poll.
- **Docs** — safer quick-start command (loopback port, persistent
  `/backups`, no `~/.ssh` mount), same-host database/volume hint, and a
  Cloudflare Tunnel guide for Bro Space.

## [0.8.1] - 2026-12-15

### Added

- **Scheduled retries defer failure alerts** — when a scheduled backup fails
  but automatic retries are still available, History shows an amber **Retrying
  at HH:MM** badge and the failure webhook waits until the retries are
  exhausted, the error is non-retryable, or a queued retry can no longer run.
  If a retry (or any later manual run) succeeds, the earlier failed attempt is
  marked **Recovered by retry** with a link to the successful run and no alert
  fires. Recovered failures no longer count as recent/active failures in Status
  and the dashboard, and failure webhook templates gain a `{{retryAttempts}}`
  tag. History rows expose `retryState`, `retryAt` and `recoveredByHistoryId`.
  Retries orphaned by a restart are resolved as exhausted on startup with one
  alert per backup for failures that ended within 24 hours.
- **SSH connect retry** — a transient failure while opening an SSH connection
  (timeout, reset, refused, DNS, banner exchange) is retried up to 3 times
  (2 s / 5 s backoff) before the run fails, and each retry is logged. Auth and
  host-key errors are never retried, and remote commands/transfers are never
  replayed.
- **About & updates** — a new Settings section shows the running version,
  whether an update or a security advisory applies, when the last check ran
  and the upgrade command, plus links to the docs, changelog and issue tracker.
  **Check now** re-asks GitHub on demand (at most once a minute). The dashboard
  update banner links to it.

### Fixed

- Concurrent runs could fail with `Cannot create a mode-0700 SSH temp
  directory: ENOENT …`: the temp-dir write probe used a pid-only file name, so
  parallel runs deleted each other's probe. The probe is now unique and the
  verified directory is cached.
- The timezone picker in Chromium-based browsers was missing
  `America/Argentina/Buenos_Aires` and `UTC` from its Common list; every
  curated zone is now offered in all browsers.

### Changed

- **Settings reorganised** — Settings is split into nine sections (General,
  Notifications, Data & maintenance, Sign-in & access, Encryption, SSH keys,
  API & MCP, Bro Space, About & updates) with a sidebar on desktop and a
  tap-through list on mobile. SSH defaults now live under SSH keys, history
  cleanup and config export under Data & maintenance, and the app password with
  passkeys under Sign-in & access. Old `/settings?tab=…` links and bookmarks
  still open the right section.
- Dependency updates: nanoid 6 and, on the landing site, Next.js 16.5.1 and
  motion 15.

## [0.8.0] - 2026-12-13

### Added

- **Prometheus metrics** — `GET /api/metrics` exposes backup health in
  Prometheus text format: enabled/overdue/running, last run and last success
  timestamps and outcome, duration, size, per-backup run counters, and cached
  storage bytes. Scrape it with a `read_only` API token; the docs include
  alert examples for failed and overdue backups.
- **Backups verify their own archives** — every Docker volume, database, Git,
  instance and encrypted-path archive is stream-tested before it is encrypted
  or lands, so a truncated archive fails the run instead of being discovered on
  restore day. S3 uploads now send a SHA-256 checksum and `HEAD` the object to
  confirm its size (providers without checksum support fall back to size-only,
  as noted in the log; write-only keys that cannot `HEAD` keep working and say
  so). Files pushed to an SSH destination are re-hashed there;
  a mismatch fails the run, and a host without `sha256sum`/`shasum` logs that
  the remote checksum was skipped. Direct Bro uploads send their SHA-256 too.
  Every check leaves a short `Verified: …` line in the run log.
- **Bandwidth limit per backup** — an optional cap (Backups → Bandwidth limit,
  in MB/s) so a run does not saturate your upload link. It applies to rsync/scp
  path copies, archive uploads to S3, Bro Space and SSH destinations, and
  streamed Docker-volume/database archives; restores always run unlimited.
  Leave it empty for no limit.
- **Smart version retention (daily / weekly / monthly)** — versioned backups can
  now keep the newest copy of each of the last N days, weeks and months
  (grandfather-father-son), instead of only the newest N copies. Set it per
  backup under the versioning options; existing "keep last N" backups are
  unchanged.
- **Linked copies (3-2-1)** — back up a *backup*: after every successful run,
  LazyBackup can copy that run's output to a second destination (local path,
  SSH server, S3 bucket, or a Bro Space friend) with its own encryption,
  versioning/file retention, history and restore. Add one from a backup's
  detail page with **Add copy**; a failing copy never affects the parent, and
  restoring a copy run restores to the parent's original source. Copies have no
  schedule of their own and are skipped by the scheduler, startup catch-up and
  the overdue badge. Manual **Run now** on a copy re-copies the parent's latest
  successful run when its artifact still exists. LazyBackup instance backups
  cannot be used as copy parents yet (their archive is passphrase-wrapped, not
  age-vault encrypted) — use a separate instance backup for the second
  destination.
- **Snapshot before upgrading** — when a new version starts for the first
  time, LazyBackup saves a copy of its database next to it
  (`data.db.pre-<version>-<time>.db`, newest 3 kept) before running
  migrations, so a failed upgrade can be rolled back by swapping the file.

- **Cancel a running backup** — **Cancel run** in History or on the backup
  page stops a run and its transfer (rsync, dumps, Docker/Git packs, S3 and
  Bro uploads) and cleans up partial files. Also available as
  `POST /api/history/:id/cancel` and the MCP `cancel_run` tool. A cancelled run
  is marked failed with "Cancelled by user" and does not send the failure
  webhook.
- **Run time limit per backup** — optional, in minutes (Advanced options). A
  run that goes over is stopped and reported as failed, with the webhook.
- **Run queue and automatic retries** — at most 3 scheduled backups run at
  once (Settings → General → *Run at most N backups at once*); the rest wait
  in a queue, and backups on the same schedule start a few seconds apart. A
  failed scheduled run is retried once by default (up to 3 times, after 5, 15
  and 45 minutes); cancelled runs and configuration errors are not retried.
  Run now always starts right away. Queued backups show a **Queued** badge.
- **Restore records** — every restore is saved with its target, result and
  log. The run page lists *Restores from this run*, the backup page shows the
  last restore, and Status warns when no restore has succeeded in 90 days.
  `GET /api/restores` lists them.
- **History cleanup** — Settings → General → Maintenance can delete runs
  older than N days (off by default), always keeping the newest 50 per backup
  and every run whose files still exist. Run logs older than 30 days are
  trimmed to their last 16 KB, and the database is compacted afterwards.
  **Clean up now** runs it on demand.
- **Disk space warnings** — runs log a warning when the temp directory or a
  local destination is low on space; Status and the dashboard show free space
  for backup storage, and `/api/metrics` adds free/total bytes.

- **Post-backup and on-failure commands** — next to pre-backup commands,
  run commands after a successful backup (for example restart a database
  container) or when a run fails, on the same host. They get `LB_BACKUP_ID`,
  `LB_BACKUP_NAME`, `LB_HISTORY_ID`, `LB_STATUS`, `LB_ARTIFACT` and
  `LB_ERROR`. A failing post-backup command is logged but keeps the run
  successful; on-failure commands don't run when you cancel a run. API tokens
  need `remote_exec` to set them, like pre-backup commands.
- **Retention preview** — **Preview** next to the retention settings (and on
  the backup page) lists what is at the destination and shows which versions
  or files the policy would keep or delete, and why, before anything is
  deleted. Also `GET /api/backups/:id/retention-preview` and the MCP
  `preview_retention` tool.
- **Update notice** — the dashboard shows a small, dismissible banner when a
  new LazyBackup version is out. If the version you run is affected by a
  published security advisory, the banner stays and Status raises a security
  alert. The check only talks to GitHub once a day; set
  `DISABLE_UPDATE_CHECK=true` to turn it off.

### Fixed

- **Runs interrupted by a restart no longer block their backup** — after a
  restart, runs that were in progress are marked failed right away instead
  of blocking **Run now** for up to 6 hours.
- **Scheduled runs use your latest connection settings** — editing a
  server, S3 profile or Git repository takes effect on the next scheduled
  run without restarting LazyBackup.
- **Linked copies are never silently skipped** — a copy that cannot start
  (for example because its parent started again) now records a failed run
  with the reason, and copies missed because LazyBackup restarted run
  shortly after startup.
- **Delete dialogs mention Bro Space copies** — deleting a run or a backup
  whose files are stored with a friend now says that the friend's copy is
  deleted too.
- **Add copy** is disabled, with the reason, for backups that cannot be
  copied (Bro Space destinations, instance backups, copies of copies).
- The schedule preview no longer flashes "fix the schedule" while settings
  load.

- **Older runs no longer restore newer data** — when a backup without
  versioning overwrites the same file or folder, older runs are marked
  *Replaced by a newer run* instead of silently restoring the latest copy.
- **Instance backups can be downloaded** from History again, for the manual
  restore.
- **Duplicate destinations written differently** (`/x/.`, `/a/../x`,
  `//x//`) are now caught when saving.
- **Instance backups ask for the archive passphrase when saved** for any
  destination that needs one, instead of failing at the first run.
- **Webhooks to LAN hostnames** such as `http://homeassistant:8123` work when
  `ALLOW_LAN_WEBHOOKS=true`.
- Leftover temp files from crashed runs are removed at startup.

### Changed

- **API tokens stay inside their permissions** — tokens without
  `remote_exec` can no longer create or change backups of local paths,
  local Docker volumes or the instance outside `BACKUP_STORAGE_PATH`, and
  can only restore a run in place (a different path, database, volume or
  host needs `remote_exec`). `read_only` tokens can no longer download
  backup contents. Browser sessions are unchanged.
- **Safer restore targets** — restores refuse to write onto system folders
  such as `/etc`, `/usr` or `/home` themselves, on this host and now also on
  remote servers (subfolders like `/etc/nginx` still work).
- **Version folders use your timezone** — new version folders are named in
  the app timezone (Settings → General) instead of the container's UTC clock,
  so smart retention keeps the right copy for each day. Existing folders keep
  their names.
- The SQLite database now runs in WAL mode and waits for a busy database
  instead of failing at once, so runs finishing at the same time no longer
  trip over each other. Expect `data.db-wal` / `data.db-shm` next to the
  database.

- **Restores default to a new location** — restoring a path backup now
  suggests a fresh `<source>-restore-<date>` folder; overwriting the original
  needs an explicit confirmation naming it (database, volume and Git restores
  always ask).
- **Postgres dumps include `--clean --if-exists`**, so restoring into a
  database that still has the old tables works. Restores also drop the
  `SET transaction_timeout` line that newer `pg_dump` versions write and older
  servers reject.
- SSH transfers (rsync/scp) now give up on an unreachable or silent host
  after about 3 minutes instead of hanging.
- Status, the dashboard and the Bro mailbox are faster on instances with a
  long history.
- **Bro Space friend cards** are tidier: Recovery kit sits with Sync, Rename
  and Remove, and storage limits and bulk delete for a friend's backups open in
  a Manage dialog.
- **Dependencies** — minor and patch updates (AWS SDK, Radix UI, TanStack
  Query); none fix a known advisory.

## [0.7.0] - 2026-12-11

### Added

- **"Switch to SSH key" on password servers** — LazyBackup generates an
  Ed25519 key in its vault, installs it on the server with the saved password,
  verifies that key login works, and switches the server to key
  authentication in one click. The server's own password login is unchanged;
  LazyBackup stops storing the password.
- **Run missed backups after startup (opt-in)** — Settings → General. After a
  power cut or other downtime, each backup that missed a scheduled time runs
  once, oldest first and strictly one at a time, so a restart does not hit
  every server at once. Off by default: missed runs wait for the next
  scheduled time.
- **Overdue badge on backup cards** — the Backups list flags active backups
  that have not finished a run within their schedule (plus 2 h), the same rule
  the Status page uses.
- **Deploy-key flow for Git repositories** — "Create key" on a Git repository
  now shows the public key to add as a read-only deploy key (GitHub, GitLab…)
  instead of a server `authorized_keys` command, and only appears for SSH URLs.

### Fixed

- **Keys created by mistake no longer pile up** — a key made with "Create key"
  in a server or Git form is removed automatically 24 h later if no server or
  repository ends up using it, and can be discarded right away from the form.
  Settings → SSH keys marks keys nothing uses.

### Security

- **LazyBro uses tar 8** — restores in LazyBro move off tar 7, which had
  published advisories about archive extraction.

### Changed

- **Key requirements are checked when saving a backup** — configurations that
  move data through a password-only server (any server source, or a server
  destination for any source type) are rejected at save time with a pointer to
  "Switch to SSH key", instead of failing on the next scheduled run.
- SSH control connections now use the system OpenSSH client (one multiplexed
  connection per operation); the `node-ssh`/`ssh2` dependency is gone.
  Password servers keep working through `SSH_ASKPASS` (no sshpass needed).
- Dependency updates (AWS SDK, Radix UI, TanStack Query, MCP handler,
  lucide-react 1.x, TypeScript 6 and newer Node types) and Bun 1.4.5 in the
  Docker image.


## [0.6.1] - 2026-12-09

### Fixed

- **Docker image for 0.6.0** — the 0.6.0 tag published LazyBro but not the
  LazyBackup image (a release check failed inside the Alpine test image).
  0.6.1 is the first image with every 0.6.0 change; see the 0.6.0 notes below.

## [0.6.0] - 2026-12-09

### Added

- **LazyBro desktop app** — LazyBro is now a real app on Windows (installer),
  macOS (.dmg) and Linux (AppImage / .deb): a tray icon (Open, Sync now,
  Install update, Quit), its own window instead of a browser tab, and native
  folder pickers. It updates itself from this version on; anyone on the old
  LazyBro download needs to install the app once from
  [lazy.zic.ar/bro/download](https://lazy.zic.ar/bro/download). The
  command-line builds stay available for servers.
- **My backups in LazyBro** — your friend can now back up their own folders
  to your LazyBackup. Folders are encrypted on their computer before upload
  (only they hold the key), split into parts, kept as versions (keep N) on a
  daily or every-N-hours schedule, and can be restored to any folder. Files
  that are locked or vanish while packing become warnings, not failures.
- **Backup key wizard** — LazyBro walks your friend through saving their
  backup key (a passphrase-protected file or a copy for a password manager)
  and proves it worked by re-opening the file or pasting the key back. After
  a reinstall, importing the key recovers the folders and versions already
  stored on the host.
- **"Their backups here" on the Bro Space card** — see how much a LazyBro
  stores on this host (folders, versions, size, last upload), pause new
  uploads, cap the space they may use, or purge what they stored.
- **Direct or relay, explained** — server-to-server runs record whether they
  went direct or through this host and why (History badge), and Validate
  says up front which way every run will go.

### Fixed

- **Almost-full servers can be backed up** — Docker volume and database
  backups stream straight to this host over SSH instead of writing the
  archive to the source server's /tmp first; restores stream back the same
  way (#67).
- **Server-to-server relay works again** — relayed runs failed with "Not
  connected to server" because the SSH sessions closed before the copy.
- **Local database dumps no longer hang** — a fast `pg_dump` / `mysqldump`
  could leave the run stuck in "running" forever.
- **LazyBro no longer closes silently when an old copy is running** — the new
  app takes over or tells you what holds its port, instead of exiting.
- **Forms** — the SSH port field can be cleared while typing, forms are no
  longer stretched on wide screens, and a few mobile screens no longer scroll
  sideways.

### Changed

- **LazyBro's page was rebuilt** — new responsive interface that fits the
  app window and small screens.
- **Bro Space hardening** — tighter limits on what a LazyBro can store
  (object count includes folders, inode floor, key length/depth), a LazyBro's
  stable id is stored only as a hash, and re-pairing never swaps a LazyBro
  for a full LazyBackup or the reverse.

## [0.5.2] - 2026-12-03

### Added

- **LazyBro download page** — [lazy.zic.ar/bro/download](https://lazy.zic.ar/bro/download)
  picks the right LazyBro build for your friend's computer, with setup steps
  (including what to do when Windows SmartScreen warns about it).

### Fixed

- **LazyBro starts again** — the 0.5.0 LazyBro downloads (all
  platforms) closed right after opening because the compiled binary could not
  find its own page. Download LazyBro again from
  [lazy.zic.ar/bro/download](https://lazy.zic.ar/bro/download).
- **Backups to a Bro friend reach LazyBro again** — LazyBro 0.5.1 refused
  every download with "Peer response requires Content-Length" (shown in
  LazyBro as "One backup is too big for this folder") because LazyBackup's
  web server drops that header on streamed responses. LazyBro 0.5.2 checks
  the size it was promised instead; update LazyBro. Two full LazyBackup
  friends had the same problem and are fixed in this release.
- **Unchanged Bro backups are no longer re-uploaded** — 0.5.0 only skipped
  unchanged uploads without versioning, and Bro destinations always keep
  versions, so every Bro run still sent its full archive. A run whose archive
  is identical to the last delivered one now reuses that version instead of
  filling a new one (also for versioned S3 backups). Retention keeps the reused
  version, and the bytes are still re-sent at least once a week.

### Changed

- **LazyBro page reorganized** — a status card on top says what LazyBro is
  doing right now (with download progress), and Overview / Settings / About
  tabs replace the long single column. Overview lists the backups stored for
  your friend and explains that the folder is their encrypted storage, not a
  place for your own files. After connecting, a short guided setup walks
  through the folder, starting at login and the speed limit.
- **LazyBro on Windows runs without a console window** — it lives in the
  background and opens in your browser. Opening LazyBro again while it runs
  brings its page back, **Quit LazyBro** (About card) stops it, and
  `lazybro.log` in its data folder records what happened, including startup
  errors.

## [0.5.0] - 2026-12-01

### Added

- **Recover from a friend after losing this instance** — instance backups can
  now go to a Bro friend (protected by their required passphrase). Settings →
  Bro Space makes a **recovery kit** (`lbrk1.` code, needs an app password or
  passkey); on a fresh install, `/recover` imports the kit, finds the instance
  archive on the friend, decrypts it and restores it on the next restart.
- **Versioned folder backups only store what changed** — new version folders on
  local or SSH destinations hard-link files that did not change since the
  previous version, so 30 versions cost about one copy plus the changes. Storage
  totals count shared files once. Encrypted, S3 and scp-only backups still keep
  full copies.
- **Unchanged S3 backups are not re-uploaded** — without versioning or file
  retention, a run whose archive is identical to the last delivered one (for
  example an idle Postgres or SQLite database, or an unchanged volume) skips the
  upload and records 0 bytes transferred. The bytes are still re-sent at least
  once a week. Bro destinations always keep versions, so they still upload
  every run.
- **Bro retention presets** — keep 1 week, 2 weeks, 1 month or 3 months; the
  number of versions follows the backup's schedule.
- **Suggested friend quota and disk checks** — the invite wizard suggests a
  quota from your backup sizes, and both sides refuse uploads that would fill
  the disk (keeping 1 GiB free) instead of failing halfway.
- **LazyBro transfer speed limit** — cap upload and download speed in the
  LazyBro page, plus a **Retry now** button.
- **Sync now and retry backoff** — each friend card has **Sync now**; an
  unreachable friend is retried with growing delays (up to 30 minutes) instead
  of every pass.
- **Grace period when removing a friend** — a removed friend's stored copies are
  kept for 7 days (or deleted at once if you choose), and the other side sees
  "friend disconnected" instead of silent errors.

### Fixed

- **Clearer Docker errors** — a missing Docker CLI (the official image ships
  without one) is now reported as such, instead of asking whether the daemon is
  running.

### Security

- **Stricter recovery archive check** — instance archives are validated from
  their raw tar headers before extraction. On the Alpine image, `tar -t` hid
  parent-directory (`../`) entries, so the check could not see them. Recovery
  is new in this release; no earlier version is affected.

### Changed

- **Dependency updates** — AWS SDK, TanStack Query, cron, mcp-handler,
  tailwind-merge, tar-stream and landing packages (minor/patch).
- **Upgrade note** — this release adds database columns (applied automatically
  on start). Update LazyBro too: older LazyBro builds ignore the token rotation
  needed for recovery kits and the new speed limit.


## [0.4.3] - 2026-11-27

### Fixed

- **v0.4.2 image was not published** — the release test suite failed on Alpine
  because the SQLite fallback test assumed `sqlite3` is absent (the image ships
  it). The assertion no longer depends on the host tooling. Same application
  changes as v0.4.2.
## [0.4.2] - 2026-11-27

### Added

- **Clear API method errors** — a request with an unsupported method to a static
  API path now gets `405 { error }` and an `Allow` header instead of an empty
  body; `OPTIONS` answers `204` with `Allow`. Routes with dynamic segments keep
  Next.js's default response.
- **Passkey count in the auth status** — `GET /api/auth/status` reports
  `passkeyCount` (`0` when none are registered).

### Fixed

- **A mistyped Docker volume is no longer a green empty backup** — the volume is
  inspected before packing and the helper no longer uses `-v`, which silently
  created a missing volume. A wrong or deleted name now fails the run with
  "volume was not found" and produces no artifact, instead of an 86-byte archive
  reported as success.
- **Editing a backup keeps the settings you did not touch** — updates now merge:
  omitted fields keep their stored values, `null` clears, and provided values are
  set. A partial update used to reset `enabled`, versioning, file retention and
  `deleteExtraneous` to their defaults.
- **Invalid cron schedules are rejected when saving** — an unparseable
  expression used to be stored on an enabled backup that then never ran.
- **Pre-backup commands can be cleared** — clearing the field now persists an
  empty value instead of keeping the old commands (#50).
- **Instance backups work outside the Docker image** — the SQLite snapshot finds
  `bun` on `PATH` (or `BUN_BINARY`) and falls back to a WAL-safe copy, so
  `bun run dev` and `bun run start` no longer fail with a `bun:` module error.
- **MCP updates no longer wipe the database password** — a full-config
  `update_backup` keeps the stored password when it is blank (the API never
  returns it) and clears it only when the source stops being a database.
- **Unusable credentials are rejected at save** — private keys are parsed,
  password auth requires a password, ports are bounded to 1–65535, S3 bucket
  names follow the provider rules, and loopback/private S3 endpoints are refused
  at write time (same `ALLOW_PRIVATE_S3_ENDPOINTS` opt-in as before).
  `install-command` answers `400` for a saved key that cannot be parsed.
- **Unknown connections return 400 instead of 500** — a backup or Git repository
  pointing at a nonexistent server, S3 profile, SSH key or peer is rejected with
  a field error (and no config is stored with a dangling peer).
- **Stale pre-backup commands no longer run for instance backups** after
  switching a configuration to "LazyBackup instance data".
- **Unknown API paths return JSON** — `404 { error }` instead of an HTML page;
  `POST /api/backups/start` answers 404 for an unknown config and 400 for a
  malformed body; restores reject non-normalized targets and report a failed
  retarget with the server name.
- **Bro delivery failures carry a reason** — the failure is persisted on the
  history row and shown in History instead of a bare "failed".
- **Webhook settings are validated** — non-http(s) URLs and unknown methods are
  refused on save, and a malformed `webhook-test` request returns 400 instead of
  firing the stored webhook.
- **Git probes fail fast** — an unreachable host now times out in about 20 s with
  "host unreachable?" instead of hanging for two minutes.
- **History detail fails fast on a missing id** — one request instead of retries.
- **`~` is expanded in system SSH key paths** (connection and validation).
- **Cloning a database or instance backup warns that its secret is not copied**
  and must be re-entered before the first run.
- **Fast dashboard first load** — the local storage walk (backup file count and
  size under `BACKUP_STORAGE_PATH`) no longer blocks the dashboard response. It
  loads in its own card: totals are cached server-side for 5 minutes
  (stale-while-revalidate), warmed at startup, and refreshed after a backup
  finishes. Large backup trees no longer make the dashboard wait seconds on a
  cold first visit.

### Changed

- **History scales better on long-lived installs** — indexes on
  `backup_history`, slimmer peer-history polling, and run logs capped at 512 KB
  (the tail is kept, with a truncation marker).
- **Peer transfers are bounded** — recall chunks stream to disk instead of being
  buffered, the per-peer lock queue is capped (`PEER_LOCK_QUEUE_MAX`, 8 by
  default) and answers 429 when full, and passphrase-wrapped instance exports
  stream the archive instead of loading it into memory.
- **Clearer volume and instance logs** — volume packs show "Docker Volume
  Backup" and instance packs "LazyBackup Instance Backup" instead of the generic
  rsync header.

## [0.4.1] - 2026-11-27

### Fixed

- **v0.4.0 image build** — the Docker image was not published because two tests
  assumed a host environment (bash available, directory permissions enforced
  for non-root) and failed inside the Alpine build. They now use POSIX `sh` and
  skip the root-only permission probe. No application code changed in this
  release; v0.4.1 ships the same changes as v0.4.0.

## [0.4.0] - 2026-11-27

### Added

- **Bro Space rebuilt around friends** — an invite wizard detects a reachable
  LAN or Tailscale address (and warns about localhost), then gives you one
  message to paste with the invite and LazyBro download links. It moves to Done
  by itself when your friend accepts. Each friend has a card with online state,
  space used in both directions, waiting uploads and the last error, plus
  "Back up to", Rename and Remove.
- **Truthful friend delivery** — History and the dashboard say "Waiting for
  {friend}" until the friend's app confirms the copy. An offline friend no
  longer fails the run; it waits and catches up. A full quota or a corrupted
  copy shows a clear error instead of a silent success.
- **Large friend restores and downloads** — artifacts move in 4 MB pieces, so
  restores from 30 MB to 800 MB work in both directions and fit Cloudflare
  Tunnel's 100 MB upload limit. The restore dialog shows progress stages, an
  offline warning and a working cancel, and never polls forever.
- **Restore from the run's own settings** — target path, database, volume and
  host are prefilled from the run snapshot instead of today's config, with a
  clear acknowledgment when you retarget.
- **LazyBro redesigned** — one three-step setup card, a connected view and
  plain-language error states. It disconnects cleanly and refuses to change the
  folder while backups are stored in it.
- **Authorize SSH keys for linked clients** — new `authorize_keys` API token
  permission (works together with Read only) and
  `POST`/`DELETE /api/servers/:id/authorize-key`. A client such as
  [sshya](https://github.com/Ceneka/sshya) sends its own public key and
  LazyBackup adds it to the server's `~/.ssh/authorized_keys` with the stored
  credentials, so keys generated inside LazyBackup stay inside it. Each call is
  audited with the key fingerprint.
- **Friends on full LazyBackup** report online state, used space and errors the
  same way LazyBro does, so mixed pairs get the same friend card.

### Fixed

- **Docker volume restores** always failed; they now upload and extract the
  archive correctly.
- **Database restores** — a failed SQLite restore could wipe the live database;
  restores are now atomic and refuse unsafe targets. Postgres restores into an
  existing database no longer apply only half the dump, MariaDB restores work
  as a non-root user, and truncated or interrupted dumps fail instead of
  reporting success.
- **Restore reliability** — restoring from an SSH destination works without
  bash and with quotes in paths; archives are verified before extraction;
  members nested under a symlink are skipped; signal-killed remote commands
  fail the restore; and two restores of the same backup can no longer race.
- **Retention** — the backup just written is never deleted, failed runs don't
  count toward the version limit, version folders no longer collide, and
  age-based cleanup works on BusyBox servers.
- **Bro Space races** — a sync timing issue could delete a freshly landed
  backup while still reporting it delivered; the friend could copy an object
  before it was fully written; revoking a friend left backups "succeeding" into
  nowhere; and one frozen friend stopped syncing for everyone. Unpairing
  deletes only this instance's tracked objects.
- **Friend lifecycle** — backups and restores fail fast against a revoked
  friend, stale delete acknowledgements can't unlink a newer artifact, and the
  history of a removed friend is marked unrestorable instead of looking valid.
- **Pre-backup commands** — a command that exits non-zero now fails the run
  before anything is transferred, instead of producing a "successful" backup.
- **Instance data** — the SQLite database is snapshotted instead of copied
  under live writes, and restores refuse to overwrite the instance's own data.
- **S3 downloads** are written with `0600`, and skipped symlinks are reported
  in the backup log.
- **History stats** count a single-archive transfer as its files and size.
- **Runs and restores are serialized** — starting a backup while the same config
  is already running attaches to that run, and a backup and a restore of the
  same config can no longer overlap.
- **Encryption preflight** — encrypted or friend backups are refused up front
  when the vault has no active age key, instead of failing mid-run.
- **Server-to-server transfers** resolve `~` in remote paths and pin the
  destination host key.

### Security

- **Next.js 15.5.29** — cross-client response injection and disclosure in
  self-hosted apps that forward fetched responses, an SVG rejection bypass in
  image optimization, and HttpOnly cookie exposure on Edge runtime routes.
- **Command injection via paths** — an API token without `remote_exec` could run
  commands on a server by using a path that started with `-`; option-like paths
  are now rejected for ssh, scp and rsync.
- **Read-only tokens** could reach a friend's write token through the API and
  probe your network through test endpoints. Read-only now blocks ad-hoc
  probes, and peer bearer tokens are redacted from responses.
- **SSRF** — a storage address of `[::]` could reach this machine's own
  services; IPv6 unspecified and multicast addresses are rejected.
- **Auth bypass via asset paths** — a request path ending in `.png` skipped the
  login check.
- **CSRF and first-run takeover** — another website could set your first
  password or make changes using your session; cookie mutations now require
  JSON from the same site, and the public setup/password routes check content
  type.
- **Durable credentials** — creating API tokens or passkeys asks for your
  password (or a passkey) again once the instance is locked, and password
  checks are throttled.
- **Secrets at rest and in `ps`** — database passwords are no longer visible in
  the process list, and the SQLite database and its WAL files are `0600`.
- **Download retries** (`?retry=1`, a recall mutation) now require write access,
  so read-only tokens cannot trigger them.
- **Bro Space hardening** — mailbox objects are capped, request bodies are
  limited, outbound requests time out, staging files stay out of the object
  namespace, and invite secrets are compared in constant time.
- **Supply chain** — GitHub Actions are pinned to commit SHAs with
  least-privilege permissions, and LazyBro releases publish `SHA256SUMS`.

### Changed

- **Public Bro addresses must use `https://`**; plain `http://` still works for
  LAN and Tailscale addresses.
- **API changes from the browser must be JSON and same-site** (CSRF
  protection).
- **Creating API tokens or passkeys** asks for a fresh password or passkey once
  the instance is protected.
- **Read-only tokens** can no longer run test requests against arbitrary hosts;
  tests of stored endpoints by id still work.
- **Success pings for friend backups** fire when the friend confirms delivery,
  not when the backup is staged here.
- **Unprotected instances** warn prominently and cannot mint API tokens or
  register passkeys until an app password or passkey exists.
- **TrueNAS compose** now pins `HOSTNAME=0.0.0.0`, so the container healthcheck
  passes like the root compose file.
- **Docs** gained a deployment hardening checklist and notes on CSRF, step-up
  and read-only token scope.

## [0.3.0] - 2026-11-21

An app-wide UI/UX pass: every screen was audited and roughly 90 issues fixed.

### Added

- **Pause / Resume backups** — toggle a schedule from the backup detail page
  or the card menu without opening the edit form (validation results are
  kept).
- **Backup health at a glance** — backup cards show the last run (success,
  failed, running, never run), the next run or "Paused", and a warning when
  validation failed. The detail page shows a live "Running since…" banner
  with a link to the log, plus encryption and file-retention settings.
- **Dashboard answers "am I protected?"** — last successful backup, overdue
  schedules, a short "needs attention" list, an alert when every backup is
  disabled, and Bro runs still waiting for the peer are no longer shown as
  landed.
- **History filters that stick** — page, search, status and date live in the
  URL (Back returns to the same view), with Today / 7 days / 30 days chips, a
  day picker, Clear filters, and a linked Statistics page with a run chart.
- **Safer restores** — the restore dialog shows which run (date, size), the
  source → target endpoints, that files missing from the backup are not
  deleted, and asks for an extra confirmation when restoring to a different
  host or path. Results stay on the page.
- **Connection readiness** — password-only servers are flagged ("path backups
  need an SSH key") on cards, detail and test results; servers show which key
  they use; test results stay visible with a copyable error; secret fields
  get show/hide; the Git form can create an SSH key.
- **Create backup from an S3 profile** — prefills the S3 source.

### Fixed

- **Backup form** — path inputs no longer lose focus on every keystroke;
  invalid cron expressions block saving instead of silently never running;
  server validation errors appear next to the field; switching source type,
  server or destination no longer leaves stale paths, containers or forced
  encryption behind; destination suggestions use the real
  `BACKUP_STORAGE_PATH` and no longer overwrite recipe defaults; missing age
  key or instance passphrase is flagged before the first run; the database
  test works with a stored password.
- **Settings** — a new API token or Bro invite code is no longer lost when
  switching tabs; a failed settings load shows an error instead of blank
  fields that could overwrite your config; Copy works on plain-HTTP LAN
  setups; webhook presets fill the form and need an explicit Save; tabs are
  kept in the URL.
- **Error states** — History, SSH keys, passkeys and Bro peers show load
  errors with Retry instead of looking empty; a failed background refresh
  keeps the data on screen with a "Couldn't refresh" notice.
- **Downloads** — the History download no longer leaves a stuck "Loading…"
  overlay, streams large artifacts instead of buffering them in the browser,
  labels encrypted `.age` files, and stops waiting for Bro when you leave.
- **Times and rates** — dashboard, history day filters and chart buckets all
  use the app timezone; success rates count finished runs only and never
  round failures up to 100%.
- **Schedules** — labels for step expressions are correct ("Every 6 hours"
  instead of "Daily at */6:00").
- **Edit pages test what's on screen** — server, S3 and Git "Test connection"
  on edit pages use the current form values, not the saved ones.
- **"Shared destination"** — no longer flagged for backups on different Bro
  peers.
- **Usability and accessibility** — card menus open upward near the bottom of
  the screen and work with the keyboard; long dialogs scroll; readable status
  badges in light and dark mode; skip-to-content link; labelled controls and
  clearer delete / revoke confirmations that name what is affected.

### Changed

- **Settings → General** saves with an explicit Save button; API tokens ask
  for an access level (Read only / Read & write / shell) before creation and
  unrestricted tokens are labelled "Full access".
- **API (additive)** — `GET /api/backups` and `/api/backups/:id` include
  `latestRun`, `nextRun` and `scheduleLabel`; `GET /api/history` accepts
  `from`/`to` day keys; `POST /api/settings` accepts a batch
  `{ settings: { … } }`; server responses include the SSH key name.

## [0.2.8] - 2026-11-21

### Added

- **Authorize SSH keys for linked clients** — new `authorize_keys` API token
  permission (works together with Read only) and
  `POST`/`DELETE /api/servers/:id/authorize-key`. A client such as
  [sshya](https://github.com/Ceneka/sshya) sends its own public key and
  LazyBackup adds it to the server's `~/.ssh/authorized_keys` with the stored
  credentials, so keys generated inside LazyBackup stay inside it. Each call is
  audited with the key fingerprint.

### Security

- **SimpleWebAuthn 14** — passkey registration and login move to
  `@simplewebauthn/server` 14.1.0 / browser 14, which fix GHSA-2g3p-m8c9-hhwh
  and GHSA-j3h4-m3m2-7p7j.
- **Landing site** — Next.js 16.4.5 for lazy.zic.ar (static export, not
  shipped in the Docker image).

### Changed

- **Dependency refresh** — 34 minor/patch updates across the app (AWS SDK,
  libsql client, Radix UI, TanStack Query, React 19.3, Tailwind 4.3, cron,
  drizzle-kit, …) and LazyBro (nanoid 6, age-encryption 0.3.1).
- **Dependabot** — now tracks the Bun lockfiles for the app, LazyBro and the
  landing site, so dependency and security updates arrive as PRs again.

## [0.2.7] - 2026-11-10

### Added

- **Backups list search** — filter the list by name as you type, client-side.

### Fixed

- **Docker healthcheck** — containers sat at `unhealthy` forever: Next.js
  standalone listened on the container IP instead of `0.0.0.0`, so the probe
  against loopback found nothing. The image and `docker-compose.yml` now set
  `HOSTNAME=0.0.0.0`; the healthcheck goes healthy without a rebuild.

### Security

- **Next.js 15.5.28** — unauthenticated RCE in the Image Optimization API via
  SVG input, a Server Actions denial of service, and SSG/ISR cache poisoning on
  self-hosted instances.
- **MCP server SDK 2.4.0** — request body and JSON-RPC batch size limits,
  per-client message isolation, and bearer token audience validation on `/mcp`.
- **drizzle-orm 0.45.4** — SQL injection via improperly escaped identifiers;
  a `shell-quote` override closes the advisory reachable through its `gel`
  driver.
- **zod 4.6.7, nanoid 5.1.16** — memory exhaustion while validating oversized
  constrained collections, and generator loops on non-positive sizes.
- **Transitive** — sharp 0.35.5 (libvips/libheif/librsvg CVEs), ws 8.22.2,
  postcss 8.5.32, source-map-js 1.2.2.

### Changed

- **Bun 1.4.4** — image and CI run the same Bun again, with the Dockerfile pin
  kept in step by hand. The 1.4.2 musl `bun test` segfault is gone; verified on
  amd64 and arm64 Alpine.
- **LazyBro release** — `softprops/action-gh-release` v3 (Node 24 runtime).

## [0.2.6] - 2026-09-21

### Fixed

- **Mobile dashboard** — header stats (servers, S3, backups) wrap under the
  title instead of overflowing.
- **History on phones** — each run is a card with name, status, source, size,
  and time at a glance. Desktop still uses the table.
- **Menu navigation** — the sheet stays open with a spinner until the new page
  is ready, plus a progress bar so a slow load is not a blank wait.
- **SSH authorize box** — shorter copy; the install command stays selectable so
  it can be copied on HTTP/LAN when the clipboard button cannot.

### Changed

- **GHCR publish** — `:latest` and version tags publish only on `v*` releases
  (not every `main` push). amd64 and arm64 build natively in parallel, then
  CI stitches a multi-arch manifest (no QEMU).

## [0.2.5] - 2026-09-18

### Fixed

- **GHCR / Alpine image** — pin Bun 1.3.13 in the Docker image (same as CI).
  Floating `oven/bun:1-alpine` pulled 1.4.2, which segfaults `bun test` on musl.

## [0.2.4] - 2026-09-18

### Security

- **Next.js 15.5.24** — patch the 15.5.x unauthenticated RCEs (Windows-hosted
  servers and Image Optimization AVIF).

## [0.2.3] - 2026-09-09

### Added

- **Git repository sources** — clone a bare mirror on this host (`git clone
  --mirror`, vault SSH key for SSH remotes), tar it, then land like a volume
  archive. Restore unpacks the mirror. Connections has a Git tab.
- **Live History** — backup start and finish stream over SSE so History
  refreshes without a reload, and a toast reports the result.
- **rsync `--delete`** — opt-in on path backups so destination files that
  vanished at the source are dropped.

### Changed

- **Connections** — Servers, S3, and Git live under one navbar item instead of
  separate top-level links.

### Fixed

- **S3 Test connection** — restore the stored-profile helper so S3 detail and
  Connections overflow menus can probe a saved profile.

## [0.2.2] - 2026-09-05

### Added

- **Dashboard day filter** — hover a Backup status bar for that day’s counts and
  success rate; click to filter the card, then open History for that day.

### Fixed

- **Verbose failure text** — Recent Activity shows a short snippet instead of
  dumping the full error across the dashboard. The history detail still has the
  complete message, in a scrollable block.
- **Toasts covering Save** — connection-test toasts sit under the navbar
  (top-right) instead of on top of Add Server / Save.
- **Docker-exec DB host** — honor a custom database host so the client inside
  the container can reach a VPS-internal or docker-network database.

## [0.2.1] - 2026-09-04

### Added

- **Docker first-run** — Compose pulls `ghcr.io/ceneka/lazybackup:latest` without
  a required `.env` (copy-paste `docker compose up`).
- **README and landing storefront** — screenshots and badges on GitHub; Get
  started points at the Docker snippet; Open Graph card for sharing.
- **GitHub community files** — CODE_OF_CONDUCT, PR/issue templates, Dependabot,
  FUNDING, and package metadata so the repo looks installable.
- **Dashboard first hour** — backup recipes and honest empty stats so a new
  instance does not look like a perfect backup record.
- **404, PWA, and version** — branded 404/error pages, web app manifest, and a
  visible app version in Settings.
- **Next cron run** — the backup form shows when the schedule will fire next
  (app timezone).
- **Gotify and Slack** — failure-webhook and success-ping presets.
- **Config export** — Settings downloads a non-secret `lazybackup-config.json`
  (no passwords, SSH/S3 keys, token hashes, or age identities). Session-only;
  no import yet.
- **Update check** — Settings (and Status) compare the running version to the
  latest GitHub release, cached about 24 hours. Offline or rate-limited
  checks stay quiet.

### Changed

- **MCP `read_only` catalog** — mutating tools are omitted from `tools/list`
  (still denied at call time). `exec_command` is only advertised when
  `remote_exec` (or a browser session) is allowed.

### Fixed

- **Empty dashboard** — recipes no longer stack on an empty Backups card; next-run
  times use a stable locale to avoid hydration mismatches.
- **Restore on Alpine** — inspect archives without requiring GNU tar.
- **Landing restore copy** — docs match SSH destination pull and host retarget.

### Security

- Fresh authentication required for age vault changes.
- Safer restore archives (reject unsafe paths / contents).
- Browser security headers.
- Logout is caller-local; outbound connections are pinned after validation.
- LazyBro control/transfer boundaries tightened; peer object streaming uses
  bounded memory.

## [0.2.0] - 2026-08-13

### Added

- **Restore from History** — Path, volume, and database restore when the artifact
  is local, on S3, on Bro, or on an SSH destination with key auth (pulled onto this
  host first). History can restore onto a different host (server picker). Encrypted
  `.age` archives decrypt automatically. Password-only SSH destinations cannot pull
  for restore. Download the artifact without restoring in place
  (`GET /api/history/:id/download`).
- **Bro mailbox retention** — Version-count and age/min-keep cleanup use the same
  rules as S3. LazyBackup advertises `deletes[]`; LazyBro unlinks and acks. Open
  recalls are skipped until they finish. Restore/download while the peer still
  holds the blob returns HTTP 202 (waiting)—not a backup failure.
- **Local Docker socket** — Volume packs and docker-exec dumps from this host’s
  Docker, not only a remote SSH server.
- **SQLite dumps** — First-class database engine → `.sqlite.gz` (native file /
  sqlite3 `.backup` only).
- **Multi-arch GHCR** — `linux/amd64` and `linux/arm64`.
- **LazyBro binaries** — linux-x64, linux-arm64, darwin-arm64, darwin-x64,
  windows-x64 ([release tag `lazybro`](https://github.com/Ceneka/lazybackup/releases/tag/lazybro)).
- **MCP** — `validate_backup`, `get_status`, and opt-in `read_only` API tokens
  (mutually exclusive with `remote_exec`).
- **Status missed schedules** — warn when enabled crons are overdue. Success-ping
  presets for Discord, ntfy, and Telegram (plus Healthchecks-style GET).
- **Install catalogs** — Unraid Community Applications XML and TrueNAS SCALE
  compose under `deploy/`.
- **Landing changelog sync** — `/changelog` is generated from this file at
  landing build time (`landing/scripts/sync-changelog.ts`); no hand mirror.
- **Landing compare page** (`/compare`) — LazyBackup vs rsync/cron, with short
  notes on Restic, Borg, and Duplicati. Positions LazyBackup as a From→To
  control plane (SSH, Docker volumes, DB dumps, MCP), not a dedup archive CLI.
- **Landing changelog** (`/changelog`) — user-facing release notes on the static
  site.
- **MCP demo callout** on the marketing home page — links to the
  [manage backups with MCP](https://lazy.zic.ar/blog/manage-backups-with-mcp)
  guide.
- **Screenshot gallery** entries for Status, Encryption (age vault), API/MCP
  settings, S3 profiles, and Bro Space (capture when a seeded UI is available).
- **Age vault blog** — [keys, export, and recovery](https://lazy.zic.ar/blog/age-vault-recovery).

### Reliability (recent main)

These landed on `main` ahead of a formal tagged release:

- **CI** — tests and build before GHCR publish; Alpine/musl regressions caught
  in the image pipeline.
- **Concurrent-run lock** — the same backup config cannot overlap itself.
- **Failure webhooks** — notify on failed runs; method, headers, and `{{tag}}`
  body templates (Settings).
- **Backup validate** — probes without transferring data; last validation
  results persist on the config.
- **Secret redaction** — server, S3, and backup API responses strip secrets
  before JSON leaves the process.

### Product surface (context for evaluators)

Also on recent `main` (see README / Features for detail): age encryption vault,
Bro Space peer destinations, instance meta-backup, WebAuthn passkeys, Status
posture page, S3-compatible endpoints, database dumps, MCP + API tokens with
optional `remote_exec`.

### Changes

- Cut GitHub Releases from CHANGELOG on v* tags, and simplify the landing page.
- Unify resource cards and S3 pages; show S3 and Bro endpoints on backup details.
- New Backup first-hour UX: VPS path/volume recipes, cron preset chips, and SSH
  key gate for path transfers.
- Self-host Inter so next dev does not fetch Google Fonts.

## Tagging practice

1. Optional: jot highlights under **Unreleased**. You do not have to list every
   commit — `bun run release -- X.Y.Z` promotes Unreleased and appends git
   subjects since the last `v*` tag (or since this file last changed).
2. Review the new `## [X.Y.Z] - YYYY-MM-DD` section, commit, tag `vX.Y.Z`, and
   `git push origin main --tags`. CI publishes `ghcr.io/ceneka/lazybackup:vX.Y.Z`
   and `:latest` on the version tag only (docs/`LICENSE`/`landing`-only paths are
   ignored) and opens a GitHub Release from that changelog section. Landing
   `/changelog` syncs on the next landing build.

[Unreleased]: https://github.com/Ceneka/lazybackup/compare/v0.12.0...HEAD
[0.2.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.0
[0.2.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.1
[0.2.2]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.2
[0.2.3]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.3
[0.2.4]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.4
[0.2.5]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.5
[0.2.6]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.6
[0.2.7]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.7
[0.2.8]: https://github.com/Ceneka/lazybackup/releases/tag/v0.2.8
[0.3.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.3.0
[0.4.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.4.0
[0.4.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.4.1
[0.4.2]: https://github.com/Ceneka/lazybackup/releases/tag/v0.4.2
[0.4.3]: https://github.com/Ceneka/lazybackup/releases/tag/v0.4.3
[0.5.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.5.0
[0.5.2]: https://github.com/Ceneka/lazybackup/releases/tag/v0.5.2
[0.6.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.6.0
[0.6.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.6.1
[0.7.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.7.0
[0.8.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.8.0
[0.8.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.8.1
[0.9.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.9.0
[0.9.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.9.1
[0.10.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.10.0
[0.11.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.11.0
[0.11.1]: https://github.com/Ceneka/lazybackup/releases/tag/v0.11.1
[0.12.0]: https://github.com/Ceneka/lazybackup/releases/tag/v0.12.0

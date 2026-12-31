# Features

Full feature reference. For the overview, see the [README](../README.md) or [lazy.zic.ar/features](https://lazy.zic.ar/features).

- **From → To** — No agent on your servers: everything runs over SSH from the LazyBackup host. Endpoints: this host, SSH servers, S3-compatible storage (MinIO, R2, B2, AWS, …), **Bro Space peers**, or Git remotes (source only)
- **Server → Server** — Ephemeral SSH key for direct rsync, or relay via the LazyBackup host when peers can’t reach each other
- **Backup jobs** — Paths, Docker volumes, database dumps, Git bare mirrors, or the LazyBackup instance; 5-field cron schedules (validated on save); exclude patterns; pre-backup shell commands (a command exiting non-zero aborts the run before transferring and creates no recovery point), **post-backup** commands (run after a successful landing; a failure is logged but never fails the run) and **on-failure** commands (run when a run fails, on a time limit, and on a user cancel when the run had already started its pre-backup commands, with `LB_STATUS=cancelled`). Lifecycle commands run on the same host as pre-backup commands and receive `LB_BACKUP_ID`, `LB_BACKUP_NAME`, `LB_HISTORY_ID`, `LB_STATUS`, `LB_ARTIFACT` and `LB_ERROR` as environment variables
- **Several at once** — When creating a backup, select several Docker volumes (with filter, **Select all**, **Select the ones without a backup** and **Backed up by** badges) or list and check several PostgreSQL/MySQL/MariaDB databases; each becomes its own ordinary backup named `<name> - <item>` at `<destination>/<slug of item>` (saved together only when every item is valid). API `POST /api/backups/bulk` / MCP `create_backups`; database listing uses `POST /api/backups/database/list` / MCP `list_databases` (native or `docker exec`; SQLite is single only).
- **Docker volumes** — Discover named volumes on this host or a source server, pack as `.tar.gz` to a destination path/prefix, restore from History. A missing volume fails the run instead of producing an empty archive. Packing streams `tar czf -` to LazyBackup; an unencrypted local destination is written in place (partial file, renamed on success), while S3/peer/SSH/encrypted destinations stage in the host's temp directory (deduplicated runs stream into the chunk store instead).
- **Database dumps** — Postgres / MySQL / MariaDB → `.sql.gz` (native client or `docker exec`); SQLite → `.sqlite.gz` (Bun `VACUUM INTO`, the `sqlite3` CLI, `python3`'s sqlite3 module, or a clearly-warned `cp` fallback for a quiet file); restore from History. If a source server has neither `sqlite3` nor `python3` with sqlite3, a SQLite database with a non-empty `-wal` or `-journal` file fails instead of copying the main file alone; the `cp` fallback also fails if the file changes or a WAL/journal appears during the copy. A SQLite source that is missing or 0 bytes fails the run and is never created; an in-place SQLite restore keeps the file's owner, mode and symbolic link. PostgreSQL dumps are taken with `--no-owner --no-acl --clean --if-exists`: ownership, privileges/ACLs, roles and cluster-global objects (users, grants, tablespaces) are **not** dumped, and restored objects belong to the restoring user; in-place restores over a database with tables work, and restores skip the `SET transaction_timeout = …;` statement emitted by `pg_dump` 17+ so an older server accepts a newer client's dump. A PostgreSQL restore is one transaction that commits only after the whole dump was read: a failed, cut or cancelled restore leaves the target as it was. If objects created after the backup depend on a table it replaces, the restore stops with that explanation and changes nothing. MySQL and MariaDB cannot roll back table changes, so a failed or cancelled restore there says that the target is **partially restored**; repeat it to completion before using the database. MySQL/MariaDB dumps include routines and triggers, and include scheduled events (`--events`) when a `SHOW EVENTS` probe with the same client/host/credentials succeeds; if the user lacks the EVENT privilege (or the probe fails) the dump still runs without events and the run log has one `WARNING` with the `GRANT EVENT` needed. Triggers or routines the backup user may not see, and the history of MariaDB system-versioned tables, also get one `WARNING` each. Each run logs how many tables, views, routines, triggers and events the database had. An empty database (all those counts zero) fails the run without touching the destination when an earlier successful run of the same database had tables, unless **Allow empty database** is on; the first empty run only warns. A backup of MySQL tables with generated columns taken with MariaDB's `mysqldump` fails with an explanation, because MySQL cannot load that dump. A row larger than the target's `max_allowed_packet` is refused before the restore changes anything. Database restores default to a new `<name>_restore_<yyyymmdd>` database and can use another connection on the target (host, port, user, password or Docker container) with a connection test; **Create the database if it does not exist** creates it only after the whole dump passed verification, notes it in the log and keeps it if a later step fails. Roles and grants are never in the dump, so a rebuilt server needs its user and permissions created first; a missing user or database fails with "Could not connect. Nothing was changed." plus the SQL to run. MySQL 8 needs more than `ALL` on the database: grant `PROCESS` and `SHOW_ROUTINE` to dump, and to restore routines or triggers with binary logging on, use a user with `SUPER` or set `log_bin_trust_function_creators=1`. The MariaDB client cannot log in to a MySQL 8 user that has the default `caching_sha2_password` plugin unless that plugin is installed (package `mariadb-connector-c` on Alpine, which the official image is based on); otherwise use `docker exec` or a `mysql_native_password` user. MySQL/MariaDB `DEFINER` clauses (including events' `/*!50117 DEFINER=…*/`) are stripped on restore, and GTID / binary log settings are left out, so a dump loads back into the server it came from. These filters act on statements only, never on row data. A server source compresses on the server and **streams the dump straight to LazyBackup over SSH** — no dump file is written in the source's `/tmp`, only a one-byte pipeline status file and a `0600` password file (SQLite still needs a short-lived snapshot there because `.backup`/`VACUUM INTO` write a file; it is deleted afterwards). Dumps land `0600`; an unencrypted local destination is written directly (no second temp copy), other destinations stage in the host's temp directory (deduplicated runs stream into the chunk store instead). Remote restores stream the stored archive into the database client over SSH.
- **Git repositories** — Connections → Git; clone `--mirror` with a vault SSH key (or public HTTPS) and land `.tar.gz` anywhere; unreachable hosts fail in ~20 s
- **S3 profiles** — Source prefixes and destination prefixes for path trees and archives; bucket names and endpoints validated on save (see [S3-compatible storage](./s3.md), including the minimal permissions policy)
- **Recovering LazyBackup itself** — A recovered instance starts with its schedules paused until you confirm that the original is off, and it can restore backups that are newer than its own records after an explicit confirmation ([details](./install.md#schedules-start-paused))
- **Deduplicated storage** — Per-backup **Deduplicate storage** (`enableDedup`, on by default for new backups except folders to a local or SSH destination): packed archives (Docker volumes, database dumps, Git mirrors, and folder backups packed as `.tar.gz`) are split into content-defined chunks stored once in `<destination>/.lazybackup-chunks/`, and each run writes only new chunks plus a `<archive>.chunks.json` manifest. Runs **stream** into the chunk store: no temporary archive or copy, only about two ~16 MiB packs of temp space, so a host with little free disk can still deduplicate (`DEDUP_ARCHIVE_STAGING=auto|stream|stage`; `auto` stages the archive first only when the temp dir clearly has room). Folder sources on this host or an SSH server, S3 prefixes and Git mirrors are **incremental**: only new or changed files are read, using a local per-backup catalog (SSH sources need GNU find and GNU tar; without them one plain `tar` streams from the source, still with no temp copy). Restores and downloads stream from the chunk store too, with a full verification pass before the target is touched. **Verify** runs as a background job from the backup page, MCP `verify_backup` or `POST /api/backups/:id/verify` (quick metadata check, or deep check that reads every pack once and verifies its SHA-256 and every chunk blob), can be scheduled (quick weekly by default, deep opt-in under Settings → Data & maintenance), and **Repair** salvages healthy chunks from damaged packs and retires damaged indexes so the next backup re-uploads what was lost. Both work on local, SSH, S3 and Bro Space destinations; on Bro Space the friend checks its own disk. Works with age encryption (chunks encrypted individually) and Bro Space always encrypts and confirms delivery only after every pack/index/manifest object is ACKed; not for LazyBackup instance backups. See [Deduplicated storage](./dedup.md) and [trust model and comparison](./dedup-trust.md)
- **Linked copies (3-2-1)** — **Add copy** re-lands a backup's latest successful output to a second destination after every run, with its own encryption, retention, history and restore. A failing copy never affects the parent
- **Restore** — One-click restore of paths, volumes, databases and Git mirrors from History, back to the source or onto another host; paths default to a fresh copy and databases to a new `<name>_restore_<yyyymmdd>` database, and in-place restores need an explicit confirmation naming the target. Database restores can fill in the connection on the target (host, port, user, password, Docker container) and create a missing database after the dump passed its checks; roles and grants are not in the dump. Artifacts on S3, Bro or an SSH destination are pulled first, and SSH-destination pulls need key auth. Restores run as background jobs with a live log and **Cancel**, and archives are verified in full before the target is touched. Path restores honour the run snapshot's metadata preservation (`preserveMetadata`), keeping hard links, ACLs, xattrs and sparse files. Every attempt is recorded with its target and log, Status flags untested backups, and `/api/metrics` exports the last successful restore timestamp. A failed restore job (HTTP or MCP) sends the failure webhook with `event: 'restore.failed'` — never for user cancels, pending Bro recalls/waiting, or synchronous validation errors before the job; restores interrupted by a restart notify once when startup marks them failed. LazyBackup instance archives are not restored through History, but can be downloaded from History for manual recovery or rebuilt on a fresh install via the Bro Space recovery kit (`/recover`, see below).
- **Backup list** — Search and filter by status, group by source or destination (a linked copy stays next to its parent), and switch between cards and compact rows. Both show the last 30 runs as coloured bars (green success, amber success with warnings, cancelled or recovered by a retry, red failed or damaged, blue running or waiting for a friend), each a link to its run. The page of a run that finished with warnings lists them at the top. Grouping is off by default and remembered per browser
- **Browse files and selective restore** — **Browse files** on a backup page (latest run whose files are still stored) or on a path or Docker volume run in History to explore folders, search, download individual files or a tar.gz selection (always plaintext), and restore only the selected files/folders with their relative paths under the target (nothing else is deleted). Deduplicated backups read only the chunks needed for the selected files. See [Browse files and selective restore](./selective-restore.md).
- **Exclude patterns** — One per line, with the meaning of `rsync --exclude` in every mode (plain, deduplicated, encrypted, S3, Docker volumes): `cache` matches at any depth, `/cache` only at the top of the source, `cache/` only folders, `**` crosses folders, and `./cache` matches nothing. `+ name` before a pattern keeps that name; Docker volumes ignore the patterns after a `+` line, so they only ever store more, and keep the empty folder of a `cache/` pattern
- **Only some folders** — `includePaths`, one path per line relative to the source: only those folders or files are stored, and exclude patterns still apply inside them. Names are literal (no wildcards). For folder backups from this host or a server. A listed path that is missing, or that is reached through a symlinked folder, fails the run before the destination is touched; with **Allow empty source** a missing one is only a warning. With **Delete extraneous files** on, what earlier runs stored from the other folders stays at the destination
- **Empty-source protection** — When a folder, S3 prefix, Docker volume or database has no files/tables to back up but an earlier successful run of the same source had some (usually a disk that is not mounted or a fresh/empty database), the run fails and alerts before touching the destination, so no good version is rotated out and `--delete` cannot empty a mirror. For databases the check compares the run's stored config (database name, host, engine, server), so a run of another database does not trigger it; a database with only views or extensions counts as empty only when all object counts are zero. The check honours the exclude patterns and stops at the first file. A symlink only counts when this run would store it (a folder copy skips links that point outside the source); the error says how many were left out. A backup that was always empty keeps running, with a warning in its log. Turn on **Allow empty source** (`allowEmptySource`, **Allow empty database** in the database form) for a source that can really be empty
- **Folder copies, the exact rules** — See [Plain folder backups](#plain-folder-backups): servers without rsync, single-file sources, a destination inside the source, symlinks, and files that vanish during a run
- **Path metadata preservation** — Optional per-backup **Keep ACLs, extended attributes, hard links and sparse files** (`preserveMetadata`, off by default) adds rsync `-H -A -X -S --numeric-ids` to plain path backups between local and SSH server endpoints, including server→server direct/relay, path linked copies and restores. Valid only for `sourceType=path` with local/server endpoints, without deduplication or encryption (both are `.tar.gz` archives that cannot carry these), and not configurable on copies (they inherit the parent's value through the run snapshot). Runs fail with an actionable error instead of silently degrading when rsync on either end lacks ACL/xattr support or would fall back to a copy without rsync. Preserving owners and ACLs may require root on the destination.
- **Validate before run** — Probe SSH/S3/paths/DB without transferring (backup detail → Validate); when `preserveMetadata` is on it also checks that rsync on each endpoint reports ACL and xattr support (and fails if not); last result is stored with a timestamp
- **Encryption** — Age vault (active / retired / compromised keys), recovery recipients, passphrase-wrapped export (Settings → Encryption); works with local, server, and S3 destinations. Bro Space destinations are always age-encrypted, except LazyBackup instance archives, which are only passphrase-wrapped
- **Bro Space** — Share encrypted backup space with a friend (Settings → Bro Space). Invite them to install **LazyBro**, or pair with another LazyBackup. Deduplicated backups on Bro Space can be verified and repaired too: the friend's app checks its own disk (update it for object checks); the hash it reports detects disk failures and lost objects, not a lying friend.
- **MCP / API tokens** — Let Cursor, Claude, or other agents manage backups via Streamable HTTP MCP at `/mcp` (Settings → API & MCP)
- **Instance backup** — Back up LazyBackup itself (SQLite + age vault + SSH key rows) as a schedulable job; the archive passphrase is required at save time for any non-local destination (and for a local destination outside `BACKUP_STORAGE_PATH`). A copy on this host dies with this machine, so prefer S3 or another server and keep the passphrase elsewhere. The backup's page offers a plain-text **Recovery sheet** download (where the archive is, what you need, non-default environment settings, steps; no secrets). Recover it on a **fresh install** on `/recover` from an uploaded archive, S3 storage, an SSH server or a Bro Space friend's copy with the `lbrk1.` recovery kit (see below), or [by hand](./install.md#restore-an-instance-by-hand).

Everyday operations:

- **Server management** — Add, edit, and test VPS connections (password or SSH key auth; keys are parsed on save)
- **Automated scheduling** — In-process cron scheduler; set an app timezone so schedules run when you expect. Ticks spread deterministically over 0–30 s and share a global FIFO queue capped by *Run at most N backups at once* (default 3; manual runs take a slot but are never queued). Optional *Run missed backups after startup* replays runs skipped while the host was down through the same queue, and failed scheduled runs retry automatically (default 1 retry: 5 min, then 15/45 min up to 3; cancelled/disabled/config-error runs are not retried). While retrying, the failed run shows an amber **Retrying at HH:MM** badge and the failure webhook is deferred until the chain exhausts or hits a non-retryable error; a later success marks the failed attempt **Recovered by retry** (no alert). Retry chains survive a restart: future retries re-arm their timer, overdue/pending ones run shortly after boot through the same queue with a small stagger, and failures older than 24 hours are not retried; each chain still sends at most one failure webhook
- **Versioned backups** — On by default for new backups (7 versions kept), except when age-based file retention or mirror deletes are requested; can be switched off, which leaves only one restore point. Timestamped snapshots with **count** retention (keep the newest N copies) or **smart** retention (keep the newest copy of each of the last N days, ISO weeks and months; restic-style, prunes after a successful run). **Preview** (edit form and backup page) lists the destination and shows exactly which versions would be kept or deleted — with the rule that keeps each one (`newest`, `daily 2026-12-10`, `weekly 2026-W49`, `monthly 2026-12`, `within newest N`) — before anything runs; unsaved form values can be previewed too. Only completed runs count: a folder left by a failed or interrupted run never takes the place of a good version, shows up in the preview as *incomplete*, and is deleted after the next successful run. A version that cannot be deleted (permissions, an S3 key without delete rights) is reported in the run log and does not stop the others. Versions are ordered by the time their run really started, so changing the app timezone does not make new ones look old. Versions of another backup that shares the same destination are never deleted or counted
- **File retention** — Optional age-based cleanup for dump-style destinations (keep a minimum number of files); mutually exclusive with versioning (saving it turns versioning off for new backups). The same preview lists the archives that the age/min-keep policy would delete, with their modification times. For folder backups, a file the source still has is never deleted, whatever its age; if the source cannot be checked, nothing is deleted
- **Status** — Answers whether backups would survive losing this machine and whether anyone would be told. It warns for: no failure webhook (info when a success ping is configured; nobody will be told when a backup fails otherwise), enabled backups that keep only one restore point (no versioning, and no versioned linked copy; instance archives already keep timestamped files; exact mirrors with delete-extraneous on are only a tip), backups whose only copies are on the source's machine (local to local, or a server source and destination on the same host; a linked copy elsewhere clears it; local destinations on NFS/SMB and FUSE or unknown filesystems are exempt), an instance backup that lands only on this host, restore proof per backup in the last 90 days (a proven linked copy proves the copy, not the parent; instance backups are left out; Bro Space backups need a manual restore from History because scheduled restore tests are unavailable), latest finished run failed on enabled backups or linked copies (including old failures; not recovered, retrying or user-cancelled; already shown by the 24-hour failure or overdue checks), plus key export/recovery recipients, restore tests, deduplication verification and disk space. Fresh instances with no backups only get tips, not warnings.
- **Mirror deletes** — Optional `rsync --delete` for plain folder backups without versioning (ticking it turns versioning off; with versioning it has no effect). Older backups of the same configuration in that folder (version folders, `.lazybackup-chunks/`, `*.chunks.json`, archives) are kept and named in the run log, so switching versioning, deduplication or encryption off never erases them; delete them by hand when you no longer need them. The destination folder of any other backup inside this one is also left alone
- **Bandwidth limit** — Optional per-backup cap in MB/s so a run does not saturate your uplink. It throttles rsync/scp path copies, archive uploads to S3, Bro Space and SSH destinations, and streamed Docker-volume/database archives; restores always run unlimited
- **Cancel and run time limits** — Stop a running backup or linked copy from History (or the backup page) with **Cancel run**; the transfer's child processes are killed, the run is recorded as failed with `Cancelled by user` and the failure webhook is **not** sent. If the run had already started its pre-backup commands, on-failure commands still run with `LB_STATUS=cancelled` (on a fresh session) so a service stopped there is started again; without started pre-backup commands they are skipped. Each backup can also set an optional **run time limit** (1–10080 minutes): a run that exceeds it is aborted with `Cancelled: run exceeded its time limit of N min` and *does* notify. There is no default limit, also not for pre-backup commands: a run that seems stuck is only reported (see *Overdue backup alerts* in [notifications](./notifications.md)). Transfer SSH clients use `ConnectTimeout=20` plus server-alive probes (`30s × 6`), so a blackholed peer fails in about three minutes instead of hanging forever.
- **History & dashboard** — Track runs, view logs, next run times, storage usage, and success rates; run logs keep the last 512 KiB (tail + truncation marker). When a non-versioned destination reuses a fixed artifact name, older runs are marked **Replaced by a newer run** so a restore cannot silently return the newest bytes. Logs older than 30 days are trimmed to their last 16 KB. Each backup’s storage card is cached per backup (5 min, Refresh re-measures); remote server/S3/Bro destinations derive totals from the run history (marked **Estimated from history**), and deduplicated backups show unique vs logical bytes with the ratio.
- **Failure webhooks** — Customizable HTTPS webhook on backup failure (`backup.failed`; resent for up to 3 days if the endpoint is unreachable), overdue or stuck backups (`backup.overdue`), failed restores (`restore.failed`, with `{{restoreId}}` and `{{restoreTarget}}`), LazyBackup itself failing to start (`instance.startup_failed`) and deduplicated-storage verification problems (`backup.verify_failed`; method, headers, `{{tag}}` body/URL templates; Discord / Telegram / Gotify / Kuma / ntfy / Slack presets)
- **Success pings** — Optional Healthchecks.io / Uptime Kuma-style ping (GET, POST or PUT) when a backup is actually delivered (Bro Space: after your friend confirms it stored it)
- **Optional app password** — Single-operator lock (set on first run or later in Settings); session cookie lasts 30 days
- **Passkeys** — WebAuthn login alongside or instead of the app password (Settings → Sign-in & access)
- **Update check** — Settings → About & updates, the dashboard and Status compare the running version with the latest GitHub release (one cached check per ~24 h; **Check now** forces a refresh at most once every 60 s; `DISABLE_UPDATE_CHECK=true` opts out). The dashboard shows a slim, dismissible upgrade banner once per release with the `docker compose pull && docker compose up -d` hint. A maintainer-curated advisory feed (`security/advisories.json`, same fetch) flags affected versions: the banner becomes a non-dismissible warning, Status raises a critical (high/critical) or warning (low/medium) check, and Prometheus exports `lazybackup_update_available` and `lazybackup_security_advisories_affecting` from the cache.

## Deduplicated storage

On by default for new backups, except folders landing on a local or SSH
destination (they keep the browsable hard-linked mirror); any backup can switch
it on or off. The packed archive of a Docker volume, database dump, Git
mirror or folder backup (packed as `.tar.gz` instead of an rsync mirror) is cut
into content-defined chunks (`fastcdc-gear32-v1`, 64 KiB / 128 KiB avg /
512 KiB; incremental folder, S3 and Git sources use `tar-member-fastcdc-v1`,
which chunks each tar member independently so unchanged files keep identical
chunks) and saved once in ~16 MiB packs under
`<destination>/.lazybackup-chunks/packs/<sha256>.pack` with one index per pack
under `index/<packId>.idx` (`.idx.age` when encrypted; encrypted blobs are
individually age-encrypted). Each run's artifact is a strict JSON manifest v2
`<archive>.chunks.json` listing the ordered chunk ids; restore and download
reassemble the original `.sql.gz` / `.sqlite.gz` / `.tar.gz` transparently (an
encrypted download still returns `.age`).

Not available for `lazybackup_instance` backups. Path
backups with dedup are no longer browsable mirrors (`deleteExtraneous` and
`--link-dest` do not apply), and unchanged-upload skipping is bypassed.

- **Streaming, little temp space.** Docker volume tars and database dumps are
  piped straight into the chunk store, so the host temp dir only holds about
  two ~16 MiB packs instead of the whole archive. `DEDUP_ARCHIVE_STAGING=auto`
  (default) stages the archive first only when the temp dir has at least
  max(2 × the backup's last successful run, that size + 1 GiB) free, which lets
  the dump finish at source speed; `stream` or `stage` forces a mode, and each
  run logs its choice in a `Deduplicated landing: …` line. The same setting
  governs restores, downloads and deduplicated linked copies (see
  [configuration](configuration.md)).
- **Incremental sources.** A deduplicated folder backup from this host or an
  SSH source lists metadata and fetches only new/changed regular files, with no
  full-tree temp dir or archive file. The per-backup source catalog lives at
  `<instanceDataDir>/cache/dedup-catalog/<configId>.ndjson.gz` and is reset when
  the destination, archive root, age key/recipients, source or exclude
  patterns change. SSH sources need GNU find and GNU tar; without them (or for
  a single file, non-UTF-8 names or very large listings) the run logs
  `Incremental source listing unavailable…; streaming a full tar from the source
  (no temporary copy)` and streams one plain `tar` from the source instead:
  every file is read and sent, but nothing is staged. S3 prefixes are
  incremental too (unchanged size, ETag and modification time are reused
  without a download), and Git mirrors stream the updated mirror while reusing
  unchanged files without reading them.
- **Streamed restores and downloads.** Restores read the archive straight from
  the chunk store: a full verification pass (every chunk, the total size and
  the content hash) runs before the target is touched, then the restore pass.
  Downloads stream to the browser. `auto` stages instead only when the temp dir
  clearly has room.
- **Low memory and fewer requests.** Chunk ids are kept in compact binary
  tables, and S3/SSH destinations keep a local cache of pack indexes so a run
  downloads only new ones (`DEDUP_INDEX_CACHE=off` disables it,
  `DEDUP_INDEX_CACHE_DIR` moves it).
- **Verify and repair before you need it.** Verify runs in the background
  (backup page **Verify** button, MCP `verify_backup`, `POST
  /api/backups/:id/verify`; results and live progress via
  `GET /api/verifications/:id`, cancelable). Quick verifies every manifest
  against the run history, parses/decrypts every index, checks pack sizes and
  that every referenced chunk resolves (and re-reads packs already known to be
  damaged); deep (`readData=true`) also reads every pack once and checks its
  SHA-256 and every chunk blob. A quick check cannot see a same-size change in
  a pack not already flagged; deep can. Checks can be scheduled under
  Settings → Data & maintenance (`dedupVerifyIntervalDays`, default 7;
  `dedupDeepVerifyIntervalDays`, default 0/off, max 365), notify the failure
  webhook with `backup.verify_failed` once per new set of damage, show in
  Status and Prometheus (`lazybackup_dedup_verify_problems`,
  `lazybackup_last_verify_success_timestamp_seconds`), mark affected history
  rows **Damaged**, and run a quick check after a successful backup when
  damaged rows exist. Errors point at missing/corrupt objects; orphan
  packs/indexes and unreferenced packs are warnings. **Repair** (backup page,
  MCP `repair_backup`, `POST /api/backups/:id/repair` with `confirm: true`)
  re-checks candidates, salvages healthy chunks from damaged packs into new
  packs and deletes damaged indexes so the next backup re-uploads lost data; it
  does not invent missing data, and old runs that need it stay Damaged. Repair
  is exclusive with backups, restores and linked copies (409). Bro Space
  destinations are supported: the friend's app checks its own disk (a deep
  check transfers no backup data; it must advertise `object-check`, otherwise
  Verify asks to update it); mailbox checks wait for the friend, survive
  restarts and expire after 7 days, while direct peers answer immediately. The
  friend computes the hash, so this detects disk failures and lost objects, not
  a lying friend; only a restore proves the data.

Retention works on manifests as usual; after retention a conservative GC
removes fully dead packs, orphan packs and stale indexes/temps older than 1 hour
(skipping the whole destination if any manifest/index is unreadable or a live
chunk has no usable pack). It also repacks live packs more than 50% dead (and
consolidates groups of at least 8 small packs per encryption mode), copying
blobs as-is into new packs and uploading every new pack/index before deleting
old indexes then old packs (bounded per run). The v2 layout (including the
manifest's sorted `packs` hint), pack/index format, manifest fields and chunker
parameters are frozen.

- **Manual recovery without LazyBackup:** download the manifest, the pack
  indexes and the packs (keeping the `packs/` and `index/` layout), then use the
  bash + `jq` + `tail`/`head` (+ `age` when encrypted) recipes that build an
  `id → pack offset length` table and slice blobs back into `restored.gz`.
  Full recipes and manifest schema: [Deduplicated storage](./dedup.md).

## Integrity checks

Archive backups are verified during the run, not only on restore day:

- **Before landing** — the freshly packed plaintext archive is streamed through gzip, and `.tar.gz` archives also have every tar header walked. A truncated or corrupt archive fails the run with `Archive self-test failed: …`; nothing broken is encrypted, uploaded, or renamed into place. Instance backups are tested before the passphrase wrap.
- **S3** — uploads send a SHA-256 checksum, then `HEAD` the object and compare its size (and the stored checksum for a single-part upload). Providers that reject checksum headers (older MinIO, B2, Garage, …) are retried once without them and verified by size; the run log says so.
- **SSH destinations** — the pushed file is re-read with `sha256sum` (fallback `shasum -a 256`) through the existing SSH control session. A mismatch fails the run; a destination with neither tool logs `Remote checksum not verified (no sha256sum/shasum)` and continues.
- **Bro Space** — direct uploads send the digest in `X-Lazybro-Sha256`; mailbox deliveries are already confirmed end to end by the ACK checksum.
- **Deduplicated stores** — S3 packs/indexes/manifests send `ChecksumSHA256` and HEAD-check the uploaded object's size; SSH uploads verify the temp file's byte size and (when `sha256sum`/`shasum` exists) SHA-256 before the atomic rename; local files are fsynced (and their directory synced) before rename. **Verify** and scheduled checks cover the store at rest (see above). Repacking in GC verifies every chunk before copying it and aborts the repack on a corrupt chunk instead of writing it into a new pack.

Each check leaves one compact `Verified: …` line in the run log. Plain path trees (rsync and per-file S3 uploads) are not included.

An archive is never written over the previous one. It goes to a hidden
`.<archive>.<random>.partial` file next to its final name (local folder or SSH
server), is checked and synced there, and only then renamed. A full disk, a cut
connection or a killed run leaves the previous archive intact. The destination
therefore needs room for the old and the new archive at the same time.

An S3 upload is skipped as unchanged only when the previous run used the same
profile, endpoint and bucket, and the object is still there with the recorded
size. An encrypted backup (S3 or Bro Space) must also have been encrypted for the
same keys: after you add or remove a recovery key, or change the active key, the
next run uploads it again even if nothing changed.

## Folders on S3

A folder stored on S3 without deduplication or encryption is one object per
file:

- **Deleted files.** LazyBackup never deletes objects from a plain S3 folder
  copy, because the prefix can hold data it did not write. Each run ends by
  writing `.lazybackup-tree-v1` under the prefix: the list of the files that run
  stored. Restore, Browse files, restore tests and linked copies read exactly
  those files, so a file you deleted at the source does not come back. Runs made
  by older versions have no list and still restore everything under the prefix.
- **Not stored:** permissions, owners, symlinks and empty folders. A restore
  leaves the permissions of files that already exist alone and gives new files
  the defaults. Use deduplication if you need them back.
- **Files S3 cannot hold.** Unreadable files, names that are not valid UTF-8 and
  object keys over 1024 bytes make the run **fail at the end**, after everything
  else was uploaded, with a list of the files. Fix, rename or exclude them. A
  file that disappears or changes during the upload is only a warning.

## Git mirrors

- The cached mirror is checked on every run (every commit and folder is
  followed, and packs up to 1 GiB in total are compared with their checksum).
  A full `git fsck` runs once a week and after an interrupted update. A damaged
  mirror is replaced by a fresh clone. If the remote itself is damaged, the run
  fails and says so.
- **Git LFS files and submodules are not in the backup**, only the LFS pointers
  and the submodule URLs. The run log warns when the default branch uses them.
- The restored mirror's default branch follows the remote. A remote without any
  branch or tag fails the run.

## Restore tests

**Verify** proves the stored chunks are intact; a **restore test** proves the
backup actually restores. Configure an interval per backup (form → **Restore
test**, or `restoreTestIntervalDays` / `restoreTestImage`), click **Restore
test** on the backup page, or call `POST /api/backups/:id/restore-test` / MCP
`test_restore`.

- **PostgreSQL, MySQL and MariaDB** load the dump into a disposable container
  with `--network none`, no published ports or bind mounts, an anonymous data
  volume, a random password and an event scheduler disabled for MySQL/MariaDB.
  The image comes from the source container when `dbClient=docker` and the
  test runs on the same host as that container, otherwise from the dump version
  header (`postgres:16`, `mysql:8.0`, `mariadb:11.4`); set `restoreTestImage`
  for PostGIS/pgvector or other variants. Before loading, the free space of the
  Docker host's data root is checked (`2.5 ×` the estimated raw dump `+ 1 GiB`)
  so a large restore test does not fill a production disk. The load uses the
  same verified pipeline as a real restore (statement filter, one PostgreSQL
  transaction), then reports exact table/row counts (with a bounded-time
  approximate fallback) and checks that a non-empty dump actually created its
  tables. It **fails** when tables, views, routines, triggers or events that the
  run recorded in its log are missing. Databases that were empty at backup time
  are valid.
  Docker runs on the source server when it has Docker, otherwise on this host;
  no Docker, a missing/unpullable image, a container that exits or is not ready,
  an OOM-killed container, a missing extension in the image, or not enough
  Docker disk space means **unavailable**, not a failed backup.
- **SQLite** decompresses to a temporary file and runs `PRAGMA integrity_check`
  plus a table count, compared with the objects the run recorded.
- **Docker volumes and packed path/Git archives** verify every tar member and
  extract to a temporary directory, comparing files/bytes with the archive.
  Without enough free temp space the test reads and validates the whole archive
  and says "checked by reading, not extracted". Git mirrors also run
  `git fsck` and count refs.
- **Path trees** (unpacked mirrors/prefixes) walk the complete tree, compare
  file/byte counts with the run history and completely read a bounded sample;
  the result says exactly how many files were sampled. Extra files (a mirror
  keeping files deleted at the source) are noted, never failures; missing files
  fail only when they exceed what skipped symlinks explain (and file retention
  is off). An absent, empty or unreadable tree still fails.
- **Never touches the real data:** the source, destination, database and volume
  are only read (or pulled to temp). Containers and temp dirs are removed on
  success, failure, cancel and the 2-hour timeout; startup (in the background)
  and the maintenance janitor remove crash leftovers, and Docker containers
  carry exact labels for this instance so other instances on the same host are
  untouched. A restore test reserves its backup against repair and skips
  retention/GC for a backup run while the test reads the destination (the next
  run applies it), but never aborts or holds up a backup.
- **Errors are distinct:** only a real restore failure (bad SQL, gzip, hash or
  archive) is `failed` and sends `backup.restore_test_failed` once per failing
  streak; cancels are silent. Environment/time/race problems are `unavailable`
  and shown as a Status warning when scheduled: no Docker, missing image or
  extension, container start/readiness/OOM failure, not enough Docker or temp
  disk space, the 2-hour timeout, a backup changing the artifact mid-test, and
  Bro Space peer artifacts (scheduling a restore test for a peer destination is
  rejected with 400). `lazybackup_instance` backups are rejected with 400. A
  recent successful restore test also satisfies the 90-day restore confidence
  warning.

## History retention & disk health

Long-running instances stay small without losing anything restorable:

- **Retention** (Settings → Data & maintenance) deletes finished runs older
  than *N* days once they fall behind the newest *runs kept per backup*
  (default 50). `0` days keeps every run forever. Only runs whose artifact is
  **already gone** are pruned: failed runs that never landed anything, and rows
  whose files were removed by version/file retention. A failed run whose
  incomplete version folder is still at the destination, a run with a live
  artifact, a `running` run, a Bro Space delivery still waiting for its ACK, the
  latest successful run of each backup, and a linked copy's parent run are
  never deleted. Old finished restore attempts are pruned with the same age and
  keep floor, always keeping the latest successful restore per backup. Finished
  verification/repair runs are pruned too, keeping the newest 20 per backup
  plus its latest verify and latest deep verify; running and waiting rows are
  always kept.
- **Log trimming**: logs older than 30 days keep only their last 16 KB (same
  truncation marker as the 512 KB per-run cap), for both backup history and
  restore attempts.
- **Clean up now** runs a pass immediately and reports how many history rows,
  restore runs, logs and audit rows it handled. Each pass also prunes the audit
  log after 180 days, checkpoints the WAL, and runs `VACUUM` when the freelist
  is worth it.
- **Crash leftovers** are swept at startup: plaintext temps in the host temp
  directory and aborted `.partial` archives under `BACKUP_STORAGE_PATH`, only
  when older than an hour and never following symlinks.
- **Disk warnings and aborts**: every run logs `Low disk space: …` (without
  failing), one line per tight filesystem, saying what the space is for and
  how to fix it. A run that is certain not to fit is refused before it starts
  (before pre-backup commands): a whole archive must land on a filesystem of
  this host (staged in the temp dir, or a non-deduplicated archive at a local
  destination, summed when they share a disk) and the free space is below the
  last run's archive. Deduplicated destinations, streams, folder trees, SQLite
  snapshots and first runs never abort, the failure stays retryable, and
  `DISK_PREFLIGHT=warn` keeps it warning-only. The temp dir is only checked when the run writes there: staged archives,
  local SQLite snapshots and relays need `max(1 GiB, 2 × the last successful
  run)`, streamed deduplicated runs 256 MiB, plain rsync transfers and dumps
  written in place nothing. A local destination is checked against twice the
  last run's new deduplicated data, changed files (plain folder trees) or
  archive size, and a shared filesystem gets one summed line. A server SQLite
  source warns when its snapshot directory (`${TMPDIR:-/tmp}` there) is
  smaller than the database. Move the host temp dir with `TMPDIR`
  ([configuration](configuration.md#temp-directory-tmpdir)). Status warns under 10% or 5 GiB
  free and fails the check under 2% or 1 GiB for both the backup storage root
  and the temp directory. The dashboard shows free/total for the storage
  filesystem, and Prometheus exposes `lazybackup_storage_free_bytes` /
  `lazybackup_storage_total_bytes`.

## Linked copies (3-2-1)

A linked copy is a backup whose source is another backup's output. Open a
backup → **Add copy** (or `/backups/new?copyOf=<id>`) and pick a second
destination: local path, SSH server, S3 prefix, or Bro Space friend. The copy
has its own name, encryption, versioning/file retention, history, restore and
pause switch, but **no source and no cron of its own**.

- After every **successful** run of the parent, each enabled copy runs, one at
  a time, with the parent's run artifact. A copy failing (bad destination,
  missing key, full disk…) records a failed run on the copy and never changes
  the parent's result.
- **Path** parents copy the destination tree from the parent run (local path,
  SSH path or S3 prefix) and still use the normal rsync / push / server→server
  direct-or-relay transfers. A path parent that packed its tree into an
  encrypted `.tar.gz` is copied as that archive.
- **Archive** parents (Docker volume, database dump, Git mirror) pull the
  parent artifact to this host, verify its checksum, decrypt it with the age
  vault when the parent encrypted it, and land it with the copy's settings.
  Unchanged-upload skipping works as usual for Bro/S3 copies.
- **LazyBackup instance** parents are not supported yet: their archive is
  passphrase-wrapped, not age-vault encrypted, so it cannot be re-landed safely.
  Use a separate instance backup for the second destination.
- **Restore** uses the parent's original source (paths, database connection,
  volume name, Git repo) merged with the copy's destination, so restoring a
  copy run restores to the original place exactly like restoring the parent
  run; History can still retarget onto another host. The copy run's restore is
  serialized with the parent, and a database copy restores with the parent's
  database credentials.
- **Manual Run now** on a copy re-copies the parent's latest successful run
  whose artifact still exists. If none exists, it fails with a clear message.
  A parent does not start while one of its copies is running, and a copy does
  not start while the parent is running.
- **Rules**: the parent must exist and must not itself be a copy (no chains),
  the parent must not be a LazyBackup instance backup, the parent's destination
  cannot be Bro Space yet, the copy must land on a different destination (and
  not inside/around the parent's destination), and the parent link cannot be
  changed after creation. Deleting a parent deletes its copies (the delete
  dialog warns).
- Copies are skipped by the cron scheduler, the startup catch-up planner and
  the overdue badge: their work follows the parent's schedule.


## Recover from an instance backup

`/recover` rebuilds a lost LazyBackup instance on a fresh install from an instance backup: **Upload an archive** (`.tar.gz` or `.tar.gz.age`, streamed to disk with a free-space check), **From S3 storage** (connection fields typed in memory, not saved; tick **This storage is on my local network** for LAN endpoints; lists `lazybackup-instance-*.tar.gz[.age]` below the prefix, newest first, download with progress and Cancel), **From a server (SSH)** (password or key, same listing/download) or **From a friend** (Bro Space recovery kit). The instance backup's page offers a plain-text **Recovery sheet** download with where the archive is, what you need (passphrase, storage keys, old app password), non-default environment settings and the steps, without secrets.

## Recover from a friend (instance recovery kit)

A **recovery kit** rebuilds a lost LazyBackup instance from the encrypted instance backup a Bro Space friend stores for you. It is a secret: keep it together with the archive passphrase — you need both.

- **Make the kit** — Settings → Bro Space → the friend's card → **Recovery kit**. This needs a locked browser session (an app password or passkey configured) plus fresh step-up (current password or passkey). The kit starts with `lbrk1.` and encodes the friend link enough to recreate it (peer id, name, inbound peer token, quota, transport, remote peer id/URL). For older pairs without a stored inbound token, LazyBackup first rotates the token and waits for the friend's LazyBro to pick it up before showing the kit. Anyone with the kit can act as your instance toward that friend; treat it like a password.
- **Rebuild on a fresh install** — Open `/recover` (also linked from Bro Space/onboarding) on a new instance with no friends and no backup configs (a retry with the same only friend and no configs is allowed; otherwise recovery is refused with 409 and nothing changes). Paste the kit to recreate the friend row and ask their app for its stored-object inventory. The friend's LazyBro must be running and the new instance must be reachable at the same address as before; the friend's app reports its inventory and the page lists archived instance backups (`lazybackup-instance-<timestamp>.tar.gz.age`, newest first).
- **Fetch and stage** — Pick an archive and **Fetch**: LazyBackup asks the friend's app to upload it (recall), waiting in the background (up to 24 h) while the friend is online; the file lands `0600` under `<instance data dir>/recovery-tmp/` and only one fetch runs at a time (the in-progress job is in memory, so a restart loses the wait/request state). Enter the **archive passphrase** (never stored). LazyBackup decrypts the archive, refuses links/special files/traversal/extra members (only flat `data.db`, `data.db-wal`, `data.db-shm`, `age-vault.json`, `ssh-keys.json`, `manifest.json` with format `lazybackup-instance-v1`), checks the SQLite header, and stages only `<db>.restore-pending` (plus optional `-wal`/`-shm`) and a marker next to the live database. Nothing live changes yet.
- **Apply on restart** — Restart LazyBackup. Before opening the database, startup swaps the staged database in, keeping the previous `data.db`/WAL/SHM as `<db>.pre-restore-<timestamp>*`, and removes the marker. Log in with the old app password and check backups/friends; schedules stay paused until you press **Resume schedules**. Limits: this path is only for a **fresh install**, requires a Bro Space friend whose inventory has an instance meta-backup, the friend's LazyBro online and reachable at the original address, and the archive passphrase; `/recover` restores the database snapshot (plus sidecars), not key files referenced only by path (the same instance-backup limit). Without a friend copy, manual recovery from a downloaded archive remains available.

## Plain folder backups

Rules for path backups that are not deduplicated or encrypted:

- **Servers without rsync.** Folders are copied as one tar stream over SSH, in
  both directions, with the same excludes, symlinks and modes and no temporary
  archive. Every file is sent on every run, versions are not hard-linked, and
  **Delete files removed at the source** cannot be applied (the run log says
  so). Install rsync on the server for incremental copies. If tar is missing
  too, a push fails and a pull copies regular files one by one with `scp`,
  checking the size of each.
- **Single-file source.** The file is copied into the destination folder under
  its own name and restored to its exact path.
- **Destination inside the source** (same machine). The destination is excluded
  from the backup and the run log says so. A destination equal to the source is
  refused, and so is deleting extra files at a destination that contains the
  source.
- **Symlinks.** Relative links that stay inside the folder are kept. Links to an
  absolute path (even one inside the folder) or out of the folder are left out:
  a stored link like that could make a later run or a restore write outside its
  target. The run log lists them, and the run page shows how many there are.
- **Files that vanish while they are read** (rsync exit code 24) only add a
  warning, unless they are more than 10% of the entries (at least 100) or half
  of them. Any other rsync error, and any vanished file in a restore, fails.
- **Changed files are found by size and date, in whole seconds** (as rsync does).
  A file that is backed up and then changed again within the same second,
  without its size changing, keeps its older content in later runs until it
  changes again. Turn on **Deduplicate storage** for folders where that can
  happen.
- **Restores compare file contents**, not only size and date, so a damaged file
  that kept both is repaired. Large restores over existing data read both sides.

**Backups made by v0.10.0 or earlier to a server without rsync** were stored one
folder too deep. Restoring the whole backup detects this and restores the inner
folder. **Browse files** shows them as they are stored. If there are several
`lazybackup-relay-…` folders with the same date, the restore stops and asks you
to pick one in Browse files.
After the next run, the old inner folder stays at an unversioned destination:
check it and delete it by hand.

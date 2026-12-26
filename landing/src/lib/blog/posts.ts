import { dockerRunCommand } from "@/lib/install-commands";

export type BlogBlock =
  | { type: "p"; text: string }
  | { type: "h2"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "img"; src: string; alt: string; caption?: string }
  | { type: "code"; code: string; lang?: string }
  | { type: "callout"; text: string }
  | { type: "link"; href: string; text: string };

export type BlogPost = {
  slug: string;
  title: string;
  description: string;
  date: string;
  dateLabel: string;
  readingMinutes: number;
  tags: string[];
  cover: { src: string; alt: string };
  body: BlogBlock[];
};

export const posts: BlogPost[] = [
  {
    slug: "lazybackup-0-11-0-data-safety",
    title: "LazyBackup 0.11.0: fail loudly, never lose the good copy",
    description:
      "0.11.0 fixes about 85 problems found in an audit of backups, retention and restores. Empty sources stop the run, retention only counts complete versions, alerts are resent, and a recovered instance starts paused.",
    date: "2026-12-26",
    dateLabel: "Dec 26, 2026",
    readingMinutes: 5,
    tags: ["release", "restore", "retention"],
    cover: {
      src: "/screenshots/dashboard.png",
      alt: "LazyBackup dashboard with recent runs, storage and backups that need attention",
    },
    body: [
      {
        type: "p",
        text: "The worst backup failure is the one that looks fine. A disk was not mounted, the run copied an empty folder, and a week later retention had replaced every good version with nothing. For 0.11.0 we went through LazyBackup looking for every way that could happen, or a restore could fail. We found about 85 problems and fixed them.",
      },
      {
        type: "callout",
        text: "Upgrading is recommended for everyone. Some backups that used to pass can now fail, because the old result was wrong. The list is at the end of this post.",
      },
      {
        type: "h2",
        text: "An empty source stops the run",
      },
      {
        type: "p",
        text: "If a folder, S3 prefix or Docker volume has no files to back up and an earlier run had some, the run fails and alerts before it touches the destination. Your last good copy stays where it is. A source that has always been empty keeps running with a warning, and Allow empty source turns the check off for one backup. LazyBro protects your friend's own folders the same way.",
      },
      {
        type: "h2",
        text: "Retention only removes what it should",
      },
      {
        type: "ul",
        items: [
          "Only completed versions count. Folders left by failed runs no longer push good versions out, and they are cleaned up.",
          "Delete files removed at the source keeps older versions, archives and deduplicated data that live in the same folder, and names them in the run log.",
          "On Bro Space, the last version your friend really holds stays until a newer one arrives.",
          "A new archive lands under a temporary name, is verified, and only then replaces the previous one. A full disk or a cut connection leaves the old archive intact.",
        ],
      },
      {
        type: "h2",
        text: "Restores that finish or tell you what happened",
      },
      {
        type: "p",
        text: "PostgreSQL restores now commit only after the whole dump was read, so an interrupted restore leaves the database as it was. MySQL and MariaDB cannot undo a load that stops halfway, so the dump is checked completely before the first statement, and an error says whether the target is unchanged or partly restored. Archives with backslashes in names, unusual links or read-only folders restore correctly, and files you deleted at the source no longer come back from a plain S3 folder.",
      },
      {
        type: "h2",
        text: "Alerts that arrive",
      },
      {
        type: "p",
        text: "An outage often breaks the backup and the webhook together. Failure alerts are now stored and sent again for up to 3 days, also after a restart. Runs interrupted by a restart alert or retry, and a run that seems stuck is reported once. If LazyBackup itself cannot start, the health check fails and the webhook receives instance.startup_failed.",
      },
      {
        type: "h2",
        text: "Recovering LazyBackup without a fight",
      },
      {
        type: "p",
        text: "After you restore LazyBackup from its own backup, the original may still be running, and two copies with the same schedules delete each other's files. A recovered instance now starts with its schedules paused. You can restore and download right away, and press Resume schedules when the original is off for good.",
      },
      {
        type: "h2",
        text: "A documented API and a bigger MCP server",
      },
      {
        type: "p",
        text: "Every endpoint now has a reference page, and your instance serves an OpenAPI spec at /api/openapi.json. Agents connected over MCP can manage S3 profiles, Git repositories and SSH keys, follow restores and restore tests, and read storage and statistics. One fix matters if an agent has edited your backups: update_backup used to reset the settings the agent left out, such as encryption or retention. Check that those are still set the way you want.",
      },
      {
        type: "h2",
        text: "A calmer interface",
      },
      {
        type: "p",
        text: "Every screen was reworked for phone and desktop: shorter pages, bigger tap targets, one line per run in History, a Save bar that is always visible in the backup form, and smaller cards in Settings.",
      },
      {
        type: "img",
        src: "/screenshots/backup-form.png",
        alt: "Backup form with titled From and To sections and a Save bar at the bottom",
        caption: "The backup form, with titled sections and the Save bar always in view.",
      },
      {
        type: "h2",
        text: "Check these after upgrading",
      },
      {
        type: "ul",
        items: [
          "Exclude patterns mean the same as in rsync everywhere. Docker volume excludes such as /cache or cache/ now take effect.",
          "A folder backup to S3 fails at the end, after uploading everything else, when a file cannot be stored. The log lists the files.",
          "Archive backups without versioning need room for the old and the new archive during a run.",
          "Unchanged archives on S3 are uploaded once more on the first run.",
          "If you use your own docker-compose.yml, raise the health check's start_period to 10m so a long upgrade is not reported as a failure.",
        ],
      },
      {
        type: "code",
        lang: "bash",
        code: `docker compose pull && docker compose up -d`,
      },
      {
        type: "link",
        href: "/changelog#0-11-0",
        text: "Full 0.11.0 changelog →",
      },
    ],
  },
  {
    slug: "test-docker-backup-restore",
    title: "How to test that your Docker backups actually restore",
    description:
      "Restore Docker volumes, Postgres and MySQL dumps into a throwaway container, check that the data is really there, and put the test on a schedule. Copy-paste commands included.",
    date: "2026-12-24",
    dateLabel: "Dec 24, 2026",
    readingMinutes: 7,
    tags: ["howto", "docker", "restore"],
    cover: {
      src: "/screenshots/restore-test.png",
      alt: "Restore test dialog in LazyBackup showing a Postgres backup that loaded, with its tables and rows",
    },
    body: [
      {
        type: "p",
        text: "Most backup setups are checked once, on the day they are built. After that, a green log line stands in for the real question: if the server died tonight, would this file bring the app back? The only way to know is to restore it somewhere harmless and look.",
      },
      {
        type: "p",
        text: "This guide does that by hand with plain Docker, for volumes, Postgres, MySQL and folders. It works with whatever tool made the backup. The last part shows how to put it on a schedule, with a script or with LazyBackup.",
      },
      {
        type: "callout",
        text: "The short version: restore into a throwaway volume or container with no network, check that your real data is in there and is recent, then delete it. Never test by restoring over production.",
      },
      {
        type: "h2",
        text: "Why checking the file is not enough",
      },
      {
        type: "p",
        text: "Testing the archive with gzip -t is a good first step, and it catches a file that was cut short. It says nothing about what is inside. These two failures both leave a perfectly valid archive:",
      },
      {
        type: "ul",
        items: [
          "The dump failed but gzip did not. In pg_dump … | gzip > app.sql.gz, the shell reports gzip's exit code. If pg_dump cannot log in, you get a 20-byte file that passes gzip -t.",
          "The volume name was wrong. docker run -v app_dta:/data creates an empty volume called app_dta instead of failing, and tar happily archives nothing.",
        ],
      },
      {
        type: "p",
        text: "Both look fine in a log for months. A restore shows them in a minute.",
      },
      {
        type: "h2",
        text: "Test a Docker volume backup",
      },
      {
        type: "p",
        text: "Extract the archive into a new volume. The backup folder is mounted read-only, so the test cannot damage it:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker volume create restore-test

docker run --rm \\
  -v restore-test:/data \\
  -v "$PWD":/backup:ro \\
  alpine tar xzf /backup/app_data.tar.gz -C /data`,
      },
      {
        type: "p",
        text: "Now compare it with the live volume (app_data here). Both are mounted read-only:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker run --rm \\
  -v app_data:/live:ro \\
  -v restore-test:/restored:ro \\
  alpine diff -rq /live /restored`,
      },
      {
        type: "p",
        text: "No output means the two are identical. On a running app some differences are normal, such as logs and files changed since the backup. What you are looking for is whole folders that exist only in /live. Check the live volume's name first with docker volume ls, because a typo here creates an empty volume too.",
      },
      {
        type: "p",
        text: "For a stronger test, start the app's own image on the restored volume with --network none and see whether it boots. Without a network it cannot send mail, call webhooks or touch your real database. Clean up when you are done:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker volume rm restore-test`,
      },
      {
        type: "callout",
        text: "If the volume holds a live database, copying its files while it runs can give you a backup that does not start. Use a database dump for those, and test the dump instead.",
      },
      {
        type: "h2",
        text: "Test a Postgres dump",
      },
      {
        type: "p",
        text: "Start an empty Postgres with the same major version as the original, create a database and load the dump:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker run -d --name restore-test --network none \\
  -e POSTGRES_PASSWORD=test postgres:16

# wait until it accepts connections
until docker exec restore-test pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done

docker exec restore-test createdb -U postgres app
gunzip -c app.sql.gz | docker exec -i restore-test \\
  psql -q -U postgres -d app -v ON_ERROR_STOP=1`,
      },
      {
        type: "p",
        text: "ON_ERROR_STOP=1 matters. Without it, psql prints errors, keeps going and still exits 0.",
      },
      {
        type: "p",
        text: "Then ask it something only your real data can answer. Use one of your own tables:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker exec restore-test psql -U postgres -d app \\
  -c "SELECT count(*), max(created_at) FROM orders"

docker rm -fv restore-test`,
      },
      {
        type: "p",
        text: "The count tells you the data is there. The newest date tells you the backup is not three weeks old, which is the failure people usually find too late.",
      },
      {
        type: "p",
        text: "If the load stops with role \"appuser\" does not exist, the dump is probably fine: it assigns ownership to a user the empty server does not have. Create that role before loading, or make the dump with pg_dump --no-owner --no-privileges. Write down which one you did, because you will need it on the bad day as well.",
      },
      {
        type: "h2",
        text: "Test a MySQL or MariaDB dump",
      },
      {
        type: "p",
        text: "Same idea. A complete mysqldump file normally ends with a comment, so start there:",
      },
      {
        type: "code",
        lang: "bash",
        code: `gunzip -c app.sql.gz | tail -n 1
# -- Dump completed on 2026-12-24  0:12:01`,
      },
      {
        type: "p",
        text: "Then load it into an empty server:",
      },
      {
        type: "code",
        lang: "bash",
        code: `docker run -d --name restore-test --network none \\
  -e MYSQL_ROOT_PASSWORD=test -e MYSQL_DATABASE=app mysql:8.0

until docker exec restore-test mysqladmin ping -h 127.0.0.1 --silent; do sleep 1; done

gunzip -c app.sql.gz | docker exec -i -e MYSQL_PWD=test restore-test mysql -uroot app
docker exec -e MYSQL_PWD=test restore-test mysql -uroot app -e "SELECT COUNT(*) FROM orders"

docker rm -fv restore-test`,
      },
      {
        type: "p",
        text: "The first start takes a few seconds, and errors while it waits are expected. For MariaDB, use a mariadb image, set MARIADB_ROOT_PASSWORD and MARIADB_DATABASE, and call mariadb and mariadb-admin instead of mysql and mysqladmin.",
      },
      {
        type: "h2",
        text: "Test a folder or bind mount",
      },
      {
        type: "p",
        text: "Restore to a new folder next to the original, never on top of it, then compare:",
      },
      {
        type: "code",
        lang: "bash",
        code: `diff -rq /srv/app /srv/app-restore-test`,
      },
      {
        type: "p",
        text: "Open a few files as well: a config, a photo, whatever you would miss most. If the backup is encrypted, do this on a different machine at least once. That is how you find out whether you can still get at the key when the original server is gone.",
      },
      {
        type: "h2",
        text: "Put it on a schedule",
      },
      {
        type: "p",
        text: "A test you run by hand happens once. This script does the Postgres test from start to finish, and exits with an error if the dump does not load or the query returns nothing:",
      },
      {
        type: "code",
        lang: "bash",
        code: `#!/usr/bin/env bash
# Usage: ./restore-test.sh app.sql.gz "SELECT count(*) FROM orders"
set -euo pipefail

dump=$1
query=$2
name=restore-test-$$

trap 'docker rm -fv "$name" >/dev/null 2>&1' EXIT

docker run -d --name "$name" --network none \\
  -e POSTGRES_PASSWORD=test postgres:16 >/dev/null

for _ in $(seq 60); do
  docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres && break
  sleep 1
done

docker exec "$name" createdb -U postgres app
gunzip -c "$dump" | docker exec -i "$name" \\
  psql -q -U postgres -d app -v ON_ERROR_STOP=1 >/dev/null

rows=$(docker exec "$name" psql -At -U postgres -d app -c "$query")
echo "restored, query returned: $rows"
[ "$rows" != "0" ] && [ -n "$rows" ]`,
      },
      {
        type: "code",
        lang: "bash",
        code: `chmod +x restore-test.sh
./restore-test.sh app.sql.gz "SELECT count(*) FROM orders"
# restored, query returned: 50000`,
      },
      {
        type: "p",
        text: "Two details do most of the work. pipefail makes a broken gunzip count as a failure, and the trap removes the container however the script ends. Run it weekly from cron and send failures somewhere you will actually see them.",
      },
      {
        type: "p",
        text: "To check that the script can fail, cut a dump short with head -c 100000 app.sql.gz > broken.sql.gz and run it on that. A test that has never failed has not been tested.",
      },
      {
        type: "h2",
        text: "The same thing in LazyBackup",
      },
      {
        type: "p",
        text: "LazyBackup has this built in since 0.10.0. Open a backup and click Restore test, or set an interval in days on the backup and it repeats by itself.",
      },
      {
        type: "img",
        src: "/screenshots/restore-test.png",
        alt: "Postgres backup in LazyBackup with the Restore test dialog open, showing Restore test passed with the tables and rows that were loaded",
        caption: "A restore test on a Postgres backup: loaded into a throwaway container, checked and removed.",
      },
      {
        type: "ul",
        items: [
          "Postgres, MySQL and MariaDB dumps load into a temporary container without network, and the result shows how many tables and rows arrived.",
          "Docker volumes, Git mirrors and packed folders are extracted to a temporary folder and compared with the archive. SQLite files get an integrity check.",
          "Plain folder backups are counted in full, and a sample of the files is read from start to finish.",
          "If the backup does not restore, the failure webhook tells you. If the test could not run, for example because Docker is missing, it says unavailable instead of calling your backup damaged.",
        ],
      },
      {
        type: "p",
        text: "Some limits to know about. Database tests need Docker on the source server, or on the LazyBackup host. The official image does not include the Docker CLI, so add the machine as an SSH server. Backups stored on a friend's disk with Bro Space, and backups of LazyBackup itself, cannot be tested this way yet; restore those by hand.",
      },
      {
        type: "p",
        text: "It also cannot know what your data should look like. It counts tables and rows, but it will not notice that the newest order is from last month. Keep one manual check for that.",
      },
      {
        type: "h2",
        text: "How often, and what to write down",
      },
      {
        type: "ul",
        items: [
          "Databases: every week, automatically.",
          "Volumes and folders: every month, and after changing the backup.",
          "The full exercise, on another machine with only your notes: once or twice a year.",
        ],
      },
      {
        type: "p",
        text: "During the full exercise, write down how long it took, which passwords and keys you needed, and where they were. That note is worth as much as the backup.",
      },
      {
        type: "link",
        href: "/blog/easily-backup-docker-database",
        text: "Need the dump first? Easily back up a Docker database →",
      },
      {
        type: "link",
        href: "/#cta",
        text: "Run LazyBackup with Docker →",
      },
    ],
  },
  {
    slug: "lazybackup-0-10-0-restore-tests",
    title: "LazyBackup 0.10.0: know it restores before you need it",
    description:
      "0.10.0 adds restore tests that load a backup into a throwaway target, Browse files to restore only the files you need, verify and repair for deduplicated storage, optional metadata preservation, failed-restore alerts and MySQL/MariaDB events.",
    date: "2026-12-23",
    dateLabel: "Dec 23, 2026",
    readingMinutes: 7,
    tags: ["release", "restore", "dedup"],
    cover: {
      src: "/screenshots/restore-test.png",
      alt: "Backup detail of a Postgres backup with the Restore test dialog open showing Restore test passed with the tables and rows that were loaded",
    },
    body: [
      {
        type: "p",
        text: "A backup run that ends green proves one thing: bytes were copied. It does not prove the dump loads, the archive extracts, or the file you deleted last week is still there. 0.10.0 closes that gap with restore tests, makes individual files reachable with Browse files and selective restore, and adds verification and repair for deduplicated storage.",
      },
      {
        type: "callout",
        text: "Summary: restore tests load the latest run into a throwaway target on demand or on a schedule; Browse files restores only the files you pick; Verify and Repair check and heal deduplicated storage; plain folder backups can preserve hard links, ACLs, xattrs, sparse files and numeric owners.",
      },
      {
        type: "h2",
        text: "A green run is not a restore",
      },
      {
        type: "p",
        text: "Every backup tool can copy a bad source or write an archive that does not load. A truncated dump, a corrupt pack or a path tree that lost files all leave a successful-looking history row. Checks during the run catch an archive that cannot be read back; a restore test goes further and proves the backup loads where it matters.",
      },
      {
        type: "h2",
        text: "Restore tests",
      },
      {
        type: "p",
        text: "Open a backup and click Restore test. LazyBackup takes the latest successful run with a stored artifact (or a chosen historyId through the API or MCP), resolves it exactly like a restore, loads it into something disposable, checks the result and removes the target. It never writes to the source, the destination, the real database or the volume.",
      },
      {
        type: "img",
        src: "/screenshots/restore-test.png",
        alt: "Postgres backup detail with the Restore test dialog open showing Restore test passed with the tables and rows that were loaded",
        caption:
          "Restore test on a Postgres backup — the latest run loaded into a throwaway container and checked.",
      },
      {
        type: "p",
        text: "What each source does:",
      },
      {
        type: "ul",
        items: [
          "PostgreSQL, MySQL and MariaDB load the dump into a temporary Docker container with --network none, no published ports or bind mounts, an anonymous volume, a random password and the MySQL/MariaDB event scheduler off. The image comes from the source container when the source uses Docker exec on the same host; otherwise it comes from the dump header (postgres:16, mysql:8.0, mariadb:11.4). Set Restore test image for PostGIS, pgvector or another variant. Free space on the Docker host is checked first, and the result reports tables and rows.",
          "SQLite decompresses to a temporary file, runs PRAGMA integrity_check and counts tables.",
          "Docker volume, path and Git archives are verified and extracted to a temp directory, comparing files and bytes with the archive; Git mirrors also run git fsck. When temp space is short it checks the complete archive by reading it instead of extracting.",
          "Plain path trees and S3 prefixes are walked completely, counts are compared with the run history, and a bounded sample (up to 32 files / 32 MiB) is read end to end. Extra files are noted, never failures; missing files fail only beyond what skipped symlinks explain.",
        ],
      },
      {
        type: "h2",
        text: "Failed is not the same as unavailable",
      },
      {
        type: "p",
        text: "A restore test that cannot run is not proof that the backup is broken. LazyBackup separates the two:",
      },
      {
        type: "ul",
        items: [
          "failed means the backup itself did not restore: bad SQL, a gzip or hash error, a corrupt archive, or missing tables where a non-empty dump should have created them. The failure webhook gets backup.restore_test_failed once per failing streak.",
          "unavailable means the environment or a race prevented the test: no Docker, not enough Docker or temp space, a missing or unpullable image, a missing database extension, a container that exits or is OOM-killed, the 2-hour timeout, the backup changing while it is read, or a Bro Space peer destination. Status warns about scheduled tests that cannot run without calling the backup damaged.",
          "Cancelling a restore test stays silent. Restore tests are not available for Bro Space peer destinations or LazyBackup instance backups; restore those manually from History.",
        ],
      },
      {
        type: "h2",
        text: "Schedule it or run it by hand",
      },
      {
        type: "p",
        text: "Set a Restore test interval (1–365 days) on the backup; a Restore test image is optional. The scheduler runs one restore test at a time. Only an ok result resets the interval; failed and unavailable attempts retry after 24 hours. A recent successful restore test also satisfies the 90-day restore-confidence check on Status, and Prometheus exports lazybackup_last_restore_test_success_timestamp_seconds. A restore test reserves the backup against Repair and skips retention/GC for a backup run while the destination is read; it never blocks or fails a backup.",
      },
      {
        type: "code",
        lang: "text",
        code: `# MCP: start a test and return a verifyId (omit wait:false to wait)
test_restore { "id": "<backup id>", "wait": false }

# REST: write token or browser session
POST /api/backups/<backup id>/restore-test
GET  /api/verifications/<verifyId>`,
      },
      {
        type: "h2",
        text: "Get back one file, not the whole backup",
      },
      {
        type: "p",
        text: "Restoring a 40 GB volume to recover one config file is a bad afternoon. On a successful path or Docker volume run, History now has Browse files: open folders, search, tick the files you want, download them or restore them over the target. Nothing else at the target is changed or deleted.",
      },
      {
        type: "img",
        src: "/screenshots/browse-files.png",
        alt: "Browse files dialog on a successful folder run in History with a folder open, files selected, and Download and Restore selected buttons",
        caption:
          "Browse files on a folder run — pick the files, download them or open the restore dialog with that selection.",
      },
      {
        type: "p",
        text: "Downloads are always plaintext, even when the backup is encrypted: a single file comes back as its bytes, and a folder or multiple files stream as a tar.gz. For restore, Restore selected… opens the normal restore dialog with the selection shown and sent as includePaths; paths stay relative under the target and folders include their descendants. Missing paths are rejected before anything is written, and existing files that are not selected are left alone.",
      },
      {
        type: "ul",
        items: [
          "Works on local, SSH, S3 and Bro Space destinations, for plain trees, archives, deduplicated backups and encrypted backups. A deduplicated backup reads only the chunks covering the selected files; Bro Space recalls only the packs and indexes needed for that selection.",
          "Path trees are listed live one directory at a time. Search is bounded (200 directories, 20,000 entries, 5 seconds, 200 results) and says when it stopped early. A symlink in any path component is rejected. Archives get a disposable local member index, built on demand in the background.",
          "API and MCP: GET /api/history/:id/files, GET /api/history/:id/files/download, and includePaths on POST /api/history/:id/restore; MCP list_backup_files and restore_history with includePaths. read_only tokens get 403 on file listing and download because file names and contents are data.",
          "Not available for database dumps, Git mirrors or LazyBackup instance archives: download the archive or use the normal restore.",
        ],
      },
      {
        type: "h2",
        text: "Verify and repair deduplicated storage",
      },
      {
        type: "p",
        text: "Deduplicated backups now check themselves. A quick check verifies manifests, indexes, pack sizes and that every chunk resolves to a pack; it also re-reads packs already known to be damaged. A deep check reads every pack once, checks its SHA-256 and decodes every chunk blob. Quick checks run weekly by default; deep checks are opt-in under Settings → Data & maintenance because reading every pack on S3 costs egress.",
      },
      {
        type: "img",
        src: "/screenshots/dedup-verify.png",
        alt: "Deduplicated backup detail with the Verify deduplicated storage dialog open showing a passed deep check",
        caption:
          "Verify deduplicated storage — quick metadata check or a deep read of every pack and chunk.",
      },
      {
        type: "p",
        text: "When a check finds damage, affected history rows get a Damaged badge and the failure webhook gets backup.verify_failed once per new damage signature. Repair salvages every healthy chunk from damaged packs into fresh packs and retires damaged indexes, so the next backup uploads the missing chunks again. It never invents data: chunks whose source is gone stay lost, and old runs that need them stay marked Damaged. Repair is exclusive with backups, restores and linked copies of that backup. On Bro Space your friend's app checks its own disk; deep checks transfer no backup data, and the friend needs LazyBro or LazyBackup 0.10.0. The friend computes the hash, so this catches disk failures and lost objects, not a lying friend; only a restore proves the data.",
      },
      {
        type: "p",
        text: "Prometheus exports lazybackup_dedup_verify_problems and lazybackup_last_verify_success_timestamp_seconds. The full trust model is in docs/dedup-trust.md.",
      },
      {
        type: "h2",
        text: "Also in 0.10.0",
      },
      {
        type: "ul",
        items: [
          "Preserve all file metadata: optional Keep ACLs, extended attributes, hard links and sparse files on plain folder backups between local and SSH endpoints (rsync -H -A -X -S --numeric-ids). Validate checks both endpoints, runs fail instead of degrading, and it is not available with dedup or encryption.",
          "Failed restore alerts: the failure webhook sends restore.failed with the restore id and target, including restores left running by a restart. Cancelled restores stay silent.",
          "MySQL and MariaDB scheduled events are included when a SHOW EVENTS probe succeeds; without the EVENT privilege the dump still runs and the log names the GRANT EVENT needed.",
          "Deduplicated backups and restores with almost no temp space: archives stream into and out of the chunk store, using about two ~16 MiB packs instead of a full archive. DEDUP_ARCHIVE_STAGING=stream|stage forces a mode; auto stages only when the temp dir has room.",
          "Incremental dedup from S3 and Git: only new or changed objects and pack files are read.",
          "Runs that cannot fit do not start: when a whole archive must be written on this host and free space is below what the last run needed, the run stops before touching anything and names the disk. DISK_PREFLIGHT=warn keeps the old warning.",
          "Fixed: a plain folder backup of a single file restores to the exact target path; a killed restore's hidden sibling folder is cleaned up at next start; deduplicated uploads are checked for size and SHA-256 where possible; GC repack verifies every chunk before copying it.",
        ],
      },
      {
        type: "h2",
        text: "Upgrading",
      },
      {
        type: "p",
        text: "Pull the release image and recreate the container; schema additions apply automatically on start. Behavior worth knowing:",
      },
      {
        type: "ul",
        items: [
          "The first deduplicated run of each Git, S3 and folder backup after upgrading reads everything once to build its incremental catalog and caches. Later runs read only new or changed data.",
          "Verification of Bro Space backups runs on the friend's device and needs LazyBro or LazyBackup 0.10.0 there. Update the friend's app; older apps get a clear update message.",
          "Database contents could end up in run logs. Up to 0.9.1, a native PostgreSQL, MySQL or MariaDB dump taken directly on the LazyBackup host (not from an SSH server, not docker exec, not SQLite) copied the dump itself into the run log, where anyone who could open History — including a read_only API token — could read it. Upgrading removes that data from stored logs. Snapshots of the old database (data.db.pre-*) and earlier instance backups may still contain it; delete the ones you do not need.",
        ],
      },
      {
        type: "code",
        lang: "bash",
        code: `docker compose pull && docker compose up -d`,
      },
      {
        type: "link",
        href: "/changelog",
        text: "Full 0.10.0 changelog and security advisory →",
      },
    ],
  },
  {
    slug: "lazybackup-0-5-0-bro-recovery",
    title: "LazyBackup 0.5.0: recover from a friend, and only send what changed",
    description:
      "0.5.0 lets you keep a recovery kit with a Bro Space friend, restore from it on a fresh install, hard-link unchanged versions, skip unchanged S3 uploads, and gives both sides quota, disk and speed controls.",
    date: "2026-12-02",
    dateLabel: "Dec 2, 2026",
    readingMinutes: 8,
    tags: ["release", "bro-space"],
    cover: {
      src: "/screenshots/bro-space.png",
      alt: "Settings Bro Space with a friend card, the Recovery kit button, and the removed-friends grace period list",
    },
    body: [
      {
        type: "p",
        text: "A backup copy on the same machine does not survive that machine. A copy in a friend’s spare room does. 0.5.0 closes the loop for Bro Space: your instance backup can now sit with a friend, a recovery kit tells a fresh install where to find it, and unchanged data stops being re-sent.",
      },
      {
        type: "callout",
        text: "Summary: instance backups can go to a Bro friend, a recovery kit restores them on a new install, unchanged versions are hard-linked, unchanged S3 uploads are skipped, and friends get quota, disk and speed controls. Upgrade LazyBro on the friend’s machine too.",
      },
      {
        type: "link",
        href: "/bro",
        text: "Read the Bro Space overview →",
      },
      {
        type: "h2",
        text: "Why offsite at a friend’s place",
      },
      {
        type: "p",
        text: "Your friend installs LazyBro (Linux, macOS or Windows), picks a folder and leaves it running. They only ever store age-encrypted files they cannot open. Nothing needs a port open on their side: LazyBro only dials out to your LazyBackup. Two LazyBackup instances can also pair with each other and trade space.",
      },
      {
        type: "h2",
        text: "Recovery kit: restore after losing the server",
      },
      {
        type: "p",
        text: "Instance backups (SQLite, the age vault and SSH key rows) can now go to a Bro friend. They always need an archive passphrase, and that passphrase is the only protection on the archive. The kit is what makes the copy useful after the server is gone:",
      },
      {
        type: "ol",
        items: [
          "On the running instance, open Settings → Bro Space and choose Recovery kit. It needs an app password or passkey set on the instance, and a signed-in session.",
          "Copy the lbrk1. code. It is secret, so store it somewhere safe.",
          "Install LazyBackup fresh. Open /recover, paste the kit, and wait for the list of stored backups to arrive from the friend.",
          "Choose the instance archive, enter its passphrase, and restart the instance. The restore runs on the next start, and schedules stay paused until you press Resume schedules.",
        ],
      },
      {
        type: "callout",
        text: "The new instance must be reachable at the same address as the old one, and the friend’s LazyBro must be running for the download. Without the archive passphrase the archive cannot be opened.",
      },
      {
        type: "h2",
        text: "Less to send, less on disk",
      },
      {
        type: "p",
        text: "Two separate mechanisms, with different limits:",
      },
      {
        type: "ul",
        items: [
          "Versioned folder backups to a local or SSH destination hard-link files that did not change since the previous version. The run log says “Incremental: unchanged files hard-linked from …”. Thirty versions cost about one copy plus the changes, and storage totals count shared files once. Encrypted and S3 backups without deduplicated storage, and folder copies to servers without rsync, still keep full copies.",
          "Bro and S3 backups without file retention skip the upload when the archive is identical to the last delivered one; versioned Bro and S3 runs reuse the previous version's object instead of filling a new folder. The run records 0 bytes transferred and “upload skipped”. The bytes are still re-sent at least once a week, so a remote copy that went missing is repaired.",
        ],
      },
      {
        type: "p",
        text: "Where skips happen: idle Postgres or SQLite dumps, and an unchanged volume or folder archive, on Bro and S3 destinations without file retention. Where they do not: MySQL and MariaDB dumps, because mysqldump writes its run time into the file by default, so the bytes differ on every run; file-retention backups; LazyBackup instance archives; and deduplicated backups (which already store chunks once). Git mirrors are persistent and fetched incrementally, so they are not cloned fresh every run.",
      },
      {
        type: "h2",
        text: "Being a good guest",
      },
      {
        type: "p",
        text: "A friend gives you space they also use. 0.5.0 adds the controls on both sides:",
      },
      {
        type: "ul",
        items: [
          "Quota: the invite wizard offers 10, 25, 50 or 100 GB, or a custom size. A Suggested chip sizes it from your current backups × versions kept, plus 25% room.",
          "Disk checks: an upload that would leave less than 1 GB free on the host is refused up front, on both sides, instead of failing halfway.",
          "Speed: LazyBro’s Transfer speed card caps upload and download speed, and Retry now runs a pass immediately.",
          "Sync now and backoff: a full LazyBackup friend card has Sync now. An unreachable friend is retried with growing delays, up to 30 minutes.",
          "Retention presets: keep 1 week, 2 weeks, 1 month or 3 months. The number of stored versions follows your schedule inside that window, capped at 100.",
          "Removing a friend: their stored copies are kept for 7 days, so you can still restore. Delete now removes them at once. The friend’s side shows the connection as disconnected.",
        ],
      },
      {
        type: "h2",
        text: "Honest limits",
      },
      {
        type: "ul",
        items: [
          "The friend must keep LazyBro running for new backups and restores to move. Restores from a friend are as fast as their upload.",
          "Your LazyBackup needs an address LazyBro can reach: an HTTPS URL or Tailscale.",
          "What a friend holds is the quota from the invite. Separately, a single backup file can be at most 32 GiB, and a friend holds at most 20 000 files.",
          "Recovery kits need an app password or passkey on the instance.",
        ],
      },
      {
        type: "h2",
        text: "Upgrading",
      },
      {
        type: "ul",
        items: [
          "The release adds database columns. They are applied automatically on start; no config rewrite.",
          "Update LazyBro on each friend’s machine too. Older LazyBro builds ignore the token rotation that recovery kits need, and they do not have the speed limit.",
          "Recovery expects the new instance at the same address the old one used.",
        ],
      },
      {
        type: "link",
        href: "/changelog",
        text: "Full 0.5.0 changelog →",
      },
    ],
  },
  {
    slug: "lazybackup-0-3-0-ui-ux",
    title: "LazyBackup 0.3.0: a UI that tells you what needs attention",
    description:
      "The 0.3.0 UI/UX pass: health at a glance, one-click Pause/Resume, safer restores, navigable history, connection readiness, and settings with an explicit Save.",
    date: "2026-11-21",
    dateLabel: "Nov 21, 2026",
    readingMinutes: 7,
    tags: ["release", "ui", "product"],
    cover: {
      src: "/screenshots/backup-detail.png",
      alt: "Backup detail page with a live Running since banner, a Pause button, and encryption and file-retention rows",
    },
    body: [
      {
        type: "p",
        text: "0.3.0 is an app-wide UI/UX pass. We audited every screen—dashboard, backups, history, connections, settings, dialogs—and fixed roughly 90 issues. The From → To model did not change: same jobs, same artifacts, same history. What changed is what the UI tells you, and how hard it is to do the wrong thing.",
      },
      {
        type: "callout",
        text: "This is a UI release. No database migration, no config rewrite, no new required settings—pull the image and reload.",
      },
      {
        type: "h2",
        text: "Health at a glance",
      },
      {
        type: "p",
        text: "The dashboard now answers the operator question directly: am I protected? It shows the last successful backup, whether schedules are overdue, and a short Needs attention list of jobs that missed their window. If every backup is disabled, an amber banner says nothing will run on schedule. Bro runs still waiting for the peer no longer look like they landed.",
      },
      {
        type: "p",
        text: "Backup cards work at job level. Each card shows the last run—success, failed, running, or Never run—with a relative time, the next run or Paused, and a Validation failed badge when the last check found a problem. The detail page adds a live Running since HH:MM (elapsed) banner with a View log link, plus the encryption, file-retention, and versioning settings without opening the edit form.",
      },
      {
        type: "img",
        src: "/screenshots/dashboard.png",
        alt: "Dashboard with last success, overdue schedules, a Needs attention list, and the backup status chart",
        caption:
          "Dashboard — last success, overdue schedules, and the jobs that need attention.",
      },
      {
        type: "img",
        src: "/screenshots/backups.png",
        alt: "Backup cards showing last-run status, next run, Paused, and Validation failed badges",
        caption:
          "Backup cards — last run, next run or Paused, and a warning when validation failed.",
      },
      {
        type: "img",
        src: "/screenshots/backup-detail.png",
        alt: "Running backup detail with the live Running since banner, Pause button, and encryption and retention rows",
        caption:
          "A running job — live elapsed time, a log link, and the settings that matter without opening Edit.",
      },
      {
        type: "h2",
        text: "Pause and resume without touching the schedule",
      },
      {
        type: "p",
        text: "Schedules stop for maintenance windows, not because you want to rewrite a cron expression. Pause and Resume are one click from the backup detail page or the card’s overflow menu. Pausing keeps the configuration and the last validation result; resuming puts the next run back on the schedule. A paused job shows Paused where the next run would be, so silence is not mistaken for health.",
      },
      {
        type: "h2",
        text: "Safer restores",
      },
      {
        type: "p",
        text: "The restore dialog now shows what you are about to do before the button is live: which run (date and size), the source endpoint, and the target host with the path, database, or volume. For path restores it states the rule plainly: this is a merge, and files at the target that are not in the backup are not deleted. Database restores warn that existing objects may be overwritten or conflict depending on the dump.",
      },
      {
        type: "p",
        text: "If you change the host or target away from the backup’s source, a checkbox appears: I understand this restores to a different host or target than the backup’s source location. Restore stays disabled until you tick it. The run page keeps the result—success or failure, with the log—as an alert, so the outcome does not disappear with the dialog.",
      },
      {
        type: "img",
        src: "/screenshots/restore-dialog.png",
        alt: "Restore dialog with the selected run, From and To endpoints, a merge note, and the restore target field",
        caption:
          "Restore — the run, the endpoints, and the merge rule before anything runs.",
      },
      {
        type: "h2",
        text: "History you can navigate",
      },
      {
        type: "p",
        text: "History filters live in the URL: page, search, status, and date. Press Back from a run and you return to the same filtered view. Quick ranges—Today, 7 days, 30 days—sit next to a day picker and Clear filters. A Statistics page charts runs over time; day boundaries and chart buckets use the app timezone.",
      },
      {
        type: "p",
        text: "Failed runs put the error at the top of the run page instead of burying it in the log. A running run stays current on its detail page. Downloads stream large artifacts instead of buffering them in the browser, encrypted .age files are labelled, and the button no longer leaves a stuck Loading overlay. Bro downloads stop waiting when you leave the page.",
      },
      {
        type: "img",
        src: "/screenshots/history.png",
        alt: "History list with mixed run statuses, search and status filters, and Today, 7 days, and 30 days chips",
        caption:
          "History — filters, quick date ranges, and status at a glance; the view survives Back.",
      },
      {
        type: "img",
        src: "/screenshots/history-detail.png",
        alt: "Failed run detail page with a red error alert at the top and restore controls",
        caption:
          "A failed run — the error is visible before the log, with copy and restore within reach.",
      },
      {
        type: "h2",
        text: "Connection readiness",
      },
      {
        type: "p",
        text: "Password-only servers are called out before a transfer fails: a Password only badge on the card, the SSH key name when one is configured, and a note that path backups need a key. Test connection on an edit page now uses the values currently on screen, not the saved ones, and the result stays visible with a copyable error. Secret fields get show/hide, and the Git form can create an SSH key on the spot.",
      },
      {
        type: "img",
        src: "/screenshots/connections.png",
        alt: "Connections Servers tab with Key and Password only badges and the key name shown on each card",
        caption:
          "Connections → Servers — key state is visible before a job runs.",
      },
      {
        type: "h2",
        text: "Settings that don’t bite",
      },
      {
        type: "p",
        text: "Settings → General now has an explicit Save changes button. Timezone, SSH defaults, and the rest of the General fields wait for it; nothing is applied until you click. Webhook presets fill the form and stop there—review the placeholders, send a test (it uses the values on screen), then click Save webhook settings. One-time values such as a new API token or a Bro invite code now live in a banner above the tabs, so switching tabs does not destroy them. The active tab is in the URL, so a reload stays put.",
      },
      {
        type: "p",
        text: "API tokens now ask for an access level before creation: Read only, Read & write, or Read, write & shell. Nothing is preselected. Existing unrestricted tokens are labelled Full access, so you can see which ones can do everything; read-only tokens are marked and write tools are omitted from their MCP catalog.",
      },
      {
        type: "img",
        src: "/screenshots/mcp-api.png",
        alt: "Settings API & MCP tab with the access-level choices and existing tokens labelled Full access and Read only",
        caption:
          "Settings → API & MCP — choose the token’s access level before it exists.",
      },
      {
        type: "h2",
        text: "Accessible and keyboard-friendly",
      },
      {
        type: "p",
        text: "The pass was not only cosmetic: a skip-to-content link, labelled controls, status badges that stay readable in light and dark mode, keyboard-operable card menus that flip near the viewport edge, scrollable dialogs, and delete or revoke confirmations that name what is affected.",
      },
      {
        type: "img",
        src: "/screenshots/dashboard-dark.png",
        alt: "Dashboard in dark mode with readable status badges, last success, and the backup status chart",
        caption: "Dark mode — the same health signals, readable badges.",
      },
      {
        type: "h2",
        text: "Upgrading",
      },
      {
        type: "p",
        text: "Pull the release image and recreate the container. There is no database migration and no configuration rewrite; jobs, history, keys, and peers stay where they are.",
      },
      {
        type: "code",
        lang: "bash",
        code: `# pin the release
docker pull ghcr.io/ceneka/lazybackup:v0.3.0

# or track latest
docker pull ghcr.io/ceneka/lazybackup:latest

# compose
docker compose pull && docker compose up -d`,
      },
      {
        type: "p",
        text: "Behavior changes worth knowing on upgrade:",
      },
      {
        type: "ul",
        items: [
          "Settings → General saves only when you click Save changes. On Settings → Notifications, webhook presets only fill the form until you click Save webhook settings.",
          "New API tokens require an access level—Read only, Read & write, or Read, write & shell. Existing unrestricted tokens show as Full access.",
          "Dashboard and History day filters, chart buckets, and scheduled times use the app timezone. Success rate counts finished runs only, so running jobs cannot skew it.",
          "The backup form rejects invalid cron expressions at save time instead of storing a schedule that never runs.",
        ],
      },
      {
        type: "p",
        text: "The full list is in the 0.3.0 section of the changelog.",
      },
    ],
  },
  {
    slug: "age-vault-recovery",
    title: "Age vault: keys, export, and recovery",
    description:
      "Create an age key, export and acknowledge a copy, add recovery recipients, and turn encryption on for a backup—before Bro Space or a disk failure makes it urgent.",
    date: "2026-08-13",
    dateLabel: "Aug 13, 2026",
    readingMinutes: 6,
    tags: ["howto", "encryption", "recovery"],
    cover: {
      src: "/screenshots/encryption.png",
      alt: "LazyBackup Settings Encryption tab with an active age key, a retired key, and recovery recipients",
    },
    body: [
      {
        type: "p",
        text: "LazyBackup can age-encrypt artifacts before they land on disk, S3, or a Bro peer. Keys live in an instance vault: one active identity for new encrypts, plus retired or compromised keys kept only so old ciphertext can still decrypt. Recovery is extra public age1… recipients added on every encrypt—not a second copy of your private key on this box.",
      },
      {
        type: "callout",
        text: "If every private identity is gone—this instance, your offline export, and any recovery keys—the ciphertext is gone. There is no backdoor.",
      },
      {
        type: "h2",
        text: "Step 1 — Create a key",
      },
      {
        type: "ol",
        items: [
          "Open Settings → Encryption.",
          "Generate key (or Create new key if a vault already exists).",
          "Creating a new key demotes the previous active key to retired. Decrypt still tries every identity in the vault—never a silent overwrite.",
        ],
      },
      {
        type: "img",
        src: "/screenshots/encryption.png",
        alt: "Encryption settings with an active key, a retired key, and a recovery recipient",
        caption: "Settings → Encryption — vault, export, and recovery recipients on one tab.",
      },
      {
        type: "h2",
        text: "Step 2 — Export and acknowledge",
      },
      {
        type: "p",
        text: "Private identities stay on this instance. Export a copy (plaintext or passphrase-wrapped) and store it somewhere you would trust after the box dies. Then acknowledge the export in the UI so Status stops warning. Skip the ack and encrypted/Bro jobs still run—you just have no proof you saved a disaster-recovery copy.",
      },
      {
        type: "ul",
        items: [
          "Plaintext export: the age identity file. Treat it like a password dump.",
          "Passphrase wrap: same identity, encrypted so a stolen file isn’t immediately usable.",
          "Ack is a checkbox on this instance, not a second backup of the key.",
        ],
      },
      {
        type: "h2",
        text: "Step 3 — Recovery recipients",
      },
      {
        type: "p",
        text: "Add extra public age1… keys under recovery recipients. Every encrypt includes the active key plus those recipients. Keep the matching private keys offline (another machine, a hardware token workflow, a printed paper key). They are how you unlock ciphertext if this LazyBackup—and its vault—are gone.",
      },
      {
        type: "callout",
        text: "Recovery recipients are public keys only. They do not live as private identities in this vault. Losing the instance without an export still means you need those offline private keys.",
      },
      {
        type: "h2",
        text: "Step 4 — Enable on a job",
      },
      {
        type: "ol",
        items: [
          "Edit a backup (or New Backup).",
          "Turn on Encrypt with age before land (local, server, or S3 destinations).",
          "Run once and confirm History shows an encrypted artifact.",
        ],
      },
      {
        type: "p",
        text: "You need an active key in the vault first. Instance meta-backups (SQLite + vault + SSH keys) are a different path: passphrase wrap instead of this age-key encrypt. Bro destinations accept them since 0.5.0, with the passphrase required.",
      },
      {
        type: "h2",
        text: "Bro Space always encrypts",
      },
      {
        type: "p",
        text: "Peer destinations force encryption. Your friend only ever stores opaque blobs. Create and export a key before you send a Bro invite—the Status page will nag if Bro or encrypt-on jobs exist without an active key.",
      },
      {
        type: "h2",
        text: "Lose all identities = gone",
      },
      {
        type: "ul",
        items: [
          "Decrypt uses every vault identity (active, retired, compromised).",
          "Create new key retires the old one; old backups still decrypt while that retired key remains.",
          "Mark compromised to stop using a key for new work while keeping it for decrypt.",
          "If the instance, the export, and every recovery private key are lost, ciphertext cannot be restored. Age has no escrow.",
        ],
      },
      {
        type: "h2",
        text: "Quick checklist",
      },
      {
        type: "ul",
        items: [
          "Active age key created",
          "Offline export saved (plaintext or passphrase-wrapped) and acknowledged",
          "At least one recovery recipient whose private key you hold elsewhere",
          "Encrypt enabled on jobs that leave this host (required for Bro)",
        ],
      },
      {
        type: "callout",
        text: "Settings → Encryption is the vault. Export first, then encrypt. Bro Space pairing notes live in Share backup space with Bro Space.",
      },
    ],
  },
  {
    slug: "bro-space-pairing-lazybro",
    title: "Share backup space with Bro Space",
    description:
      "Invite a friend with LazyBro (or another LazyBackup): mailbox sync, age-encrypted opaque blobs, optional Tailscale on your host—no ports on their side.",
    date: "2026-08-12",
    dateLabel: "Aug 12, 2026",
    readingMinutes: 7,
    tags: ["howto", "bro-space", "encryption"],
    cover: {
      src: "/screenshots/bro-space.png",
      alt: "LazyBackup Settings Bro Space tab with a paired peer and a pending invite",
    },
    body: [
      {
        type: "p",
        text: "Bro Space is 1:1 reciprocal peer storage: you lend encrypted backup space to a friend, and they can lend some back. New pairs use a mailbox—your LazyBackup stages ciphertext locally, their side pulls when online. Backups still succeed if they’re briefly offline; sync catches up later.",
      },
      {
        type: "callout",
        text: "You need an age key in Settings → Encryption before Bro destinations work. Peer landings always encrypt; your friend only ever sees opaque blobs.",
      },
      {
        type: "h2",
        text: "Two ways to pair",
      },
      {
        type: "ul",
        items: [
          "LazyBro — lightweight outbound agent on their machine. They paste your invite, pick a folder, leave it running. Only your LazyBackup needs a reachable URL.",
          "Another LazyBackup — same invite; they Accept under Settings → Bro Space. Both instances need a reachable URL and both run the mailbox sync worker.",
        ],
      },
      {
        type: "img",
        src: "/screenshots/bro-space.png",
        alt: "Bro Space settings with a paired peer, a pending invite, and the LazyBackup address",
        caption: "Settings → Bro Space — save your address, create an invite, send it.",
      },
      {
        type: "h2",
        text: "Step 1 — Age key + your address",
      },
      {
        type: "ol",
        items: [
          "Settings → Encryption → create an age key (export and acknowledge a copy).",
          "Settings → Bro Space → set Your LazyBackup address (https://… or a Tailscale http://100.x:PORT) and Save.",
          "Create the invite before you send anything—the invite embeds that address.",
        ],
      },
      {
        type: "h2",
        text: "Step 2 — Invite (quota)",
      },
      {
        type: "p",
        text: "Under Invite a bro, pick how many GB you’ll each share, create the invite, and copy the code. Send it out-of-band (chat, Signal, whatever you trust).",
      },
      {
        type: "code",
        lang: "text",
        code: `You (LazyBackup):  Settings → Bro Space → Save address → Create invite
Friend (LazyBro):   install → paste invite → pick share folder → stay running
Friend (full LB):   Settings → Bro Space → Accept invite`,
      },
      {
        type: "h2",
        text: "Step 3 — Friend installs LazyBro",
      },
      {
        type: "p",
        text: "LazyBro is a small Bun agent. Download a binary, or build from the bro/ folder. It opens a local page (http://127.0.0.1:3789). They choose a folder for your encrypted backups, paste the invite, optionally enable start-at-login, and leave it running.",
      },
      {
        type: "code",
        lang: "bash",
        code: `# Linux x64
curl -L -o lazybro https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-linux-x64
chmod +x lazybro && ./lazybro

# Also: lazybro-linux-arm64, lazybro-darwin-arm64, lazybro-darwin-x64
# Windows: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-windows-x64.exe`,
      },
      {
        type: "ul",
        items: [
          "No public URL, ports, or Tailscale required on their side",
          "They phone home to your LazyBackup on an interval",
          "If you’re briefly down, LazyBro retries quietly",
        ],
      },
      {
        type: "h2",
        text: "Optional: Tailscale on your host",
      },
      {
        type: "p",
        text: "Friends can’t reach a CGNAT home lab without help. Tailscale belongs on the machine running LazyBackup—not inside LazyBro. The image does not bundle Tailscale (~50MB+).",
      },
      {
        type: "ol",
        items: [
          "Install Tailscale on the host; mount /var/run/tailscale into Docker if you use compose (see docker-compose.yml comments).",
          "Or use the compose overlay with TS_AUTHKEY (docker-compose.tailscale.yml).",
          "In Bro Space, when Tailscale is detected, Use as LazyBackup address fills http://100.x:PORT.",
        ],
      },
      {
        type: "h2",
        text: "Step 4 — Backup To → Bro",
      },
      {
        type: "p",
        text: "New Backup → set To to a paired bro peer (destinationKind=peer). Encryption is forced. On run, LazyBackup age-encrypts, stages under peers-staging, and marks the job successful. Their LazyBro (or peer LB) pulls via /api/peers/agent/*, stores the opaque blob, and acks. Pending sync is soft status—not a failure webhook.",
      },
      {
        type: "code",
        lang: "text",
        code: `From:  path / docker volume / database / Git repo (age-encrypted on land)
       instance meta-backup (passphrase wrap only, passphrase required)
To:    Bro peer (Settings → Bro Space)
Land:  age ciphertext → local mailbox staging → peer pull → ack`,
      },
      {
        type: "callout",
        text: "Instance meta-backups (SQLite + vault + SSH keys) can go to a Bro friend since 0.5.0. They are protected only by their archive passphrase, which is required for Bro. A recovery kit from Settings → Bro Space makes the copy restorable on a fresh install.",
      },
      {
        type: "link",
        href: "/bro",
        text: "Bro Space overview, recovery kit and limits →",
      },
      {
        type: "h2",
        text: "Restore and recalls",
      },
      {
        type: "p",
        text: "If the object is still in staging, restore can use it immediately. After the bro has pulled it, restore may wait for a recall: LazyBackup asks the peer to upload the blob back. Waiting for Bro is a soft 202—not a critical failure. Keep LazyBro running so recalls can finish. Mailbox destinations honor the same version-count and age-based file retention as S3: LazyBackup advertises deletes; LazyBro unlinks and acks. The last version your friend holds is kept until a newer one arrives. Open recalls are not deleted until they finish.",
      },
      {
        type: "h2",
        text: "Quick checklist",
      },
      {
        type: "ul",
        items: [
          "Active age key exported/acknowledged",
          "LazyBackup address saved (public HTTPS or Tailscale 100.x)",
          "Invite created with a quota you’re happy with",
          "Friend on LazyBro (outbound-only) or Accept on another LB",
          "Backup To → peer; offline/sync pending is informational",
        ],
      },
      {
        type: "callout",
        text: "That’s Bro Space: invite → mailbox → encrypted blobs on a friend’s disk. Details and Tailscale notes also live in the repo README and bro/README.md.",
      },
    ],
  },
  {
    slug: "manage-backups-with-mcp",
    title: "Manage LazyBackup with MCP",
    description:
      "Point Cursor, Claude, or any MCP client at your self-hosted LazyBackup instance—API tokens, /mcp, and one-click install.",
    date: "2026-08-11",
    dateLabel: "Aug 11, 2026",
    readingMinutes: 5,
    tags: ["product", "mcp", "agents"],
    cover: {
      src: "/screenshots/dashboard.png",
      alt: "LazyBackup dashboard with backup health — the same instance agents can manage over MCP",
    },
    body: [
      {
        type: "p",
        text: "LazyBackup already runs where you want it—home lab, VPS, or a spare box on the LAN. The new piece is letting your coding agent talk to that instance the same way you do in the UI: list jobs, kick a run, tweak a schedule, check history.",
      },
      {
        type: "p",
        text: "That’s what MCP (Model Context Protocol) is for. LazyBackup exposes a Streamable HTTP endpoint at /mcp on the same app. No separate agent on every VPS, no local bridge process you have to keep updated—just URL + token.",
      },
      {
        type: "callout",
        text: "HTTP MCP lives on the server. Cursor or Claude on your laptop connects to https://your-host/mcp with a Bearer API token. stdio would only wrap the same API from a local process; for self-hosted LazyBackup, in-app HTTP is the fit.",
      },
      {
        type: "h2",
        text: "Create a token",
      },
      {
        type: "ol",
        items: [
          "Enable an app password (recommended) so the UI and API aren’t open on the network.",
          "Open Settings → API & MCP (API tokens & MCP).",
          "Create a token and choose an access level—the plaintext stays in the banner at the top of Settings until you hide it or leave the page.",
          "Revoke anytime from the same list if a laptop or agent is gone.",
        ],
      },
      {
        type: "p",
        text: "Tokens are created with an explicit access level. Read only can inspect, call validate_backup, preview_retention, get_verification, run a quick verify_backup, and call test_server on a stored server—it cannot mutate, call test_database with ad-hoc credentials, or use any write tool (test_restore, repair_backup, list_backup_files and restore_history are omitted from its MCP catalog). Read & write can create, edit, run, and delete backups and servers, test ad-hoc database credentials, restore including selected files, run restore tests, verify, and list backup files, but has no remote shell. Read, write & shell adds exec_command and pre-backup commands. Nothing is preselected, and older unrestricted tokens are labelled Full access. Treat write tokens like the app password. Prefer HTTPS, or keep the instance on a trusted LAN.",
      },
      {
        type: "h2",
        text: "One-click install",
      },
      {
        type: "p",
        text: "After you create a token, LazyBackup builds client-specific install helpers from your current origin:",
      },
      {
        type: "ul",
        items: [
          "Add to Cursor — official deeplink that opens an install confirm with url + Authorization header",
          "Add to VS Code — vscode:mcp/install link",
          "Copy mcp.json — generic config for any client",
          "Copy Claude config — paste into Connectors / desktop config",
          "Copy Claude Code CLI — claude mcp add --transport http …",
        ],
      },
      {
        type: "code",
        lang: "json",
        code: `{
  "mcpServers": {
    "lazybackup": {
      "url": "https://your-host/mcp",
      "headers": {
        "Authorization": "Bearer lb_…"
      }
    }
  }
}`,
      },
      {
        type: "h2",
        text: "What the agent can do",
      },
      {
        type: "p",
        text: "Tools are curated for agents—not a raw dump of every REST route. Descriptions encode From → To rules (path, Docker volume, database; local / server / S3).",
      },
      {
        type: "ul",
        items: [
          "Inspect: list_backups, get_backup, list_history, get_history, get_dashboard, get_status, list_servers, list_s3_profiles",
          "Discover: find_server, list_docker_volumes, list_docker_containers, get_container_db_hints",
          "Probe: validate_backup, preview_retention, verify_backup, get_verification, test_server (read-only allowed); test_database (write only)",
          "Operate: run_backup, toggle_backup, cancel_run, test_restore, cancel_restore",
          "Manage: create_backup, update_backup, create_server, update_server, convert_server_to_key",
          "Files and restore: list_backup_files (hidden from read_only), restore_history with includePaths",
          "Shell (needs shell access): exec_command",
          "Destructive (need confirm=true): delete_backup, delete_server, repair_backup, restore_history, exec_command",
        ],
      },
      {
        type: "p",
        text: "Secrets (SSH keys, DB passwords, S3 secrets) are redacted in responses. History logs are truncated so the model isn’t buried in rsync noise. Token use bumps last-used time and writes an audit row—enough to answer “what did the agent do?”",
      },
      {
        type: "img",
        src: "/screenshots/dashboard.png",
        alt: "LazyBackup dashboard with last success and overdue schedules",
        caption: "Same dashboard your agent can summarize with get_dashboard.",
      },
      {
        type: "h2",
        text: "A prompt that works",
      },
      {
        type: "code",
        lang: "text",
        code: `List my LazyBackup jobs and run the one named "WordPress site" if it isn’t already running.
If anything failed in the last day, summarize the error from history.`,
      },
      {
        type: "p",
        text: "Or: “Add a nightly database dump from server X to this host under /backups/app-db”—then review the create_backup payload before you let it confirm anything destructive.",
      },
      {
        type: "h2",
        text: "Security notes",
      },
      {
        type: "ul",
        items: [
          "App password locks the browser UI; API tokens are for machines.",
          "Token management itself requires a session cookie—Bearer tokens cannot mint new tokens.",
          "If you skip the app password, /mcp is open like the rest of the API—fine on localhost, risky on a public VPS.",
        ],
      },
      {
        type: "callout",
        text: "Deploy LazyBackup, open Settings → API & MCP, hit Add to Cursor, and ask your agent to manage backups on the box you already trust.",
      },
    ],
  },
  {
    slug: "introducing-lazybackup",
    title: "Introducing LazyBackup",
    description:
      "A self-hosted From → To backup manager for paths, Docker volumes, and database dumps—between this host, SSH servers, and S3.",
    date: "2026-08-10",
    dateLabel: "Aug 10, 2026",
    readingMinutes: 5,
    tags: ["product", "self-hosted"],
    cover: {
      src: "/screenshots/dashboard.png",
      alt: "LazyBackup dashboard with last successful backup, overdue schedules, and the backup status chart",
    },
    body: [
      {
        type: "p",
        text: "LazyBackup is a self-hosted web app for people who already run VPS boxes, Docker stacks, and the occasional “I’ll write a cron later” script. You point it at endpoints, define a From → To job, and it transfers the data on a schedule—with history, retention, and restore when you need it.",
      },
      {
        type: "p",
        text: "No agents to install on every machine. No cloud account required. One container (or a Bun process), SSH keys for your servers, and optional S3-compatible storage.",
      },
      {
        type: "img",
        src: "/screenshots/dashboard.png",
        alt: "LazyBackup dashboard with last success, overdue schedules, and recent activity",
        caption: "Dashboard — health, last 30 days, storage, and what’s scheduled next.",
      },
      {
        type: "h2",
        text: "The idea: From → To",
      },
      {
        type: "p",
        text: "Every backup is a transfer between endpoints. Each side can be this host (where LazyBackup runs), an SSH server, or an S3-compatible profile (MinIO, R2, B2, AWS, …). That covers the directions people actually need: local↔local, local↔server, server↔server, and anything with S3 in the mix.",
      },
      {
        type: "ul",
        items: [
          "Paths — rsync (or a tar stream over SSH) between filesystems, or object prefixes",
          "Docker volumes — pack a named volume on a source server (or this host, with the Docker CLI available) to .tar.gz, streamed over SSH",
          "Databases — Postgres / MySQL / MariaDB / SQLite logical dumps to .sql.gz or .sqlite.gz",
          "Bro Space — land age-encrypted blobs on a friend’s LazyBro or another LazyBackup (mailbox sync)",
        ],
      },
      {
        type: "img",
        src: "/screenshots/backups.png",
        alt: "LazyBackup backup cards with last-run status, next run, and Paused badges",
        caption: "Jobs with endpoints, last run, next run (or Paused), and validation warnings.",
      },
      {
        type: "h2",
        text: "Server → server without babysitting",
      },
      {
        type: "p",
        text: "When both ends are servers, LazyBackup prefers a direct path: it installs an ephemeral SSH key on the destination so the source can rsync straight across. If the source cannot reach the dest, it relays through the LazyBackup host (pull, then push). S3 transfers always relay via the host.",
      },
      {
        type: "img",
        src: "/screenshots/servers.png",
        alt: "Server detail page with SSH transport details and the key in use",
        caption: "Connections → Servers — add hosts, test SSH, and keep keys in one place.",
      },
      {
        type: "h2",
        text: "Schedule, retain, restore",
      },
      {
        type: "p",
        text: "Cron runs in your app timezone. Optional versioning creates timestamped folders; file retention cleans dump-style destinations by age (local, S3, or Bro mailbox). History keeps run status, sizes, and logs. Path, volume, and database restores work from History when the artifact is local, on S3 or Bro, or on an SSH destination with a key—or download the file without restoring in place.",
      },
      {
        type: "p",
        text: "The dashboard and backup cards show the last run, the next run, and anything overdue; pause a schedule in one click when you need to, without rewriting the cron expression.",
      },
      {
        type: "img",
        src: "/screenshots/history.png",
        alt: "LazyBackup history with status filters and quick date ranges",
        caption: "History — status, sizes, logs, and filters that stay in the URL.",
      },
      {
        type: "h2",
        text: "Who it’s for",
      },
      {
        type: "ul",
        items: [
          "Homelab and self-hosters who want a UI over ad-hoc rsync scripts",
          "Small teams managing a handful of VPS with Docker and databases",
          "Anyone who wants From → To clarity instead of “backup means pull to this box only”",
        ],
      },
      {
        type: "h2",
        text: "Get it running",
      },
      {
        type: "code",
        lang: "bash",
        code: dockerRunCommand,
      },
      {
        type: "callout",
        text: "Open source (MIT) on GitHub. The command listens on localhost only: set the app password first (no users table, no SaaS signup), then drop the 127.0.0.1: prefix to reach it from your LAN.",
      },
      {
        type: "p",
        text: "For a hands-on dump walkthrough, see Easily back up a Docker database—logical dumps for Postgres/MySQL/MariaDB, not volume tarballs. Land those dumps on S3/MinIO/R2 in the sequel: Database dumps to S3. To lend encrypted space to a friend, see Share backup space with Bro Space. For the 0.3.0 UI pass—health at a glance, safer restores, and settings with an explicit Save—see LazyBackup 0.3.0: a UI that tells you what needs attention.",
      },
    ],
  },
  {
    slug: "easily-backup-docker-database",
    title: "Easily back up a Docker database",
    description:
      "Use LazyBackup’s database dump source to pull Postgres, MySQL, or MariaDB from a container into a scheduled .sql.gz—without stopping the DB.",
    date: "2026-08-11",
    dateLabel: "Aug 11, 2026",
    readingMinutes: 6,
    tags: ["howto", "docker", "database"],
    cover: {
      src: "/screenshots/db-dump-form.png",
      alt: "New backup form configured as a Postgres database dump with a Docker container selected",
    },
    body: [
      {
        type: "p",
        text: "Tar’ing a Docker volume is fine for files. For a live database, you want a logical dump: pg_dump or mysqldump while the engine is running. LazyBackup treats that as a first-class source type—Database dump—so you pick the server, the engine, and (optionally) the container, then land a .sql.gz on this host, another server, or S3.",
      },
      {
        type: "callout",
        text: "Prefer Database dump over Docker volume when the data you care about is Postgres, MySQL, or MariaDB. Volume backups are not crash-consistent for live databases.",
      },
      {
        type: "h2",
        text: "What you’ll set up",
      },
      {
        type: "ol",
        items: [
          "A server in LazyBackup with SSH key auth (needed for transfers)",
          "A backup job: From = that server, Source type = Database dump",
          "Client mode: Docker exec (into the DB container) or Native tools on the host",
          "A destination path or S3 prefix, plus a cron schedule",
        ],
      },
      {
        type: "img",
        src: "/screenshots/db-dump-form.png",
        alt: "From → To form with Source type set to Database dump and a Docker container picked",
        caption: "From → To with Source type set to Database dump.",
      },
      {
        type: "h2",
        text: "Step 1 — Add the server",
      },
      {
        type: "p",
        text: "Open Connections → Servers and add the host where Docker (or the native client) runs. The card shows a Key or Password only badge and the key name, so a password-only host is flagged before a transfer fails: it can test, but it needs an SSH key to pull dumps.",
      },
      {
        type: "img",
        src: "/screenshots/servers.png",
        alt: "Server detail page with SSH transport details and the key in use",
        caption: "One SSH endpoint per machine you dump from or push to.",
      },
      {
        type: "h2",
        text: "Step 2 — New backup → Database dump",
      },
      {
        type: "p",
        text: "Create a backup. Set From to Server, pick the host, then change Source type to Database dump. Destination can stay This host (e.g. /backups/…), another server, or S3.",
      },
      {
        type: "ul",
        items: [
          "Engine — PostgreSQL, MySQL, or MariaDB",
          "Client — Native (pg_dump / mysqldump on the host) or Docker exec (into the container)",
          "Credentials — database name, user, password (and host/port for native)",
        ],
      },
      {
        type: "img",
        src: "/screenshots/db-connection.png",
        alt: "Database section with a Test connection result",
        caption: "Engine, client, and credentials. Test connection uses the values on screen and keeps the result visible.",
      },
      {
        type: "h2",
        text: "Docker exec mode (the easy path)",
      },
      {
        type: "p",
        text: "If Postgres/MySQL runs in Docker on that server, choose Client → Docker exec. LazyBackup lists running containers and can fill engine, user, password, and database name from common env vars (POSTGRES_*, MYSQL_*, MARIADB_*). It runs pg_dump or mysqldump inside the container, gzips on the server, and streams the compressed dump straight to LazyBackup over SSH—no dump file is written to the server's /tmp, so a nearly full box can still be backed up.",
      },
      {
        type: "code",
        lang: "text",
        code: `From:  Server → Database dump → Docker exec → your DB container
To:    This host / Server / S3 prefix
Out:   something like app_2026-08-11_….sql.gz`,
      },
      {
        type: "h2",
        text: "Step 3 — Schedule and retention",
      },
      {
        type: "p",
        text: "Set a cron expression (runs in the app timezone from Settings). For dump folders, enable file retention so old .sql.gz files age out while you keep a minimum count. Versioning is useful for path trees; for single dump files, retention is usually enough.",
      },
      {
        type: "img",
        src: "/screenshots/history.png",
        alt: "Backup history with status filters and quick date ranges",
        caption: "After a run, History shows status, size, and logs—and restore when you need it.",
      },
      {
        type: "h2",
        text: "Restore later",
      },
      {
        type: "p",
        text: "From History, restore loads the dump into the target engine (local artifact, or pull from S3, Bro, or an SSH destination with a key first). The restore dialog shows the run and the target, and the database note warns that existing objects may conflict or be overwritten. Same idea as the dump: native client or docker exec on the destination side of the restore flow. You can restore onto a different host from the Restore onto picker; retargeting asks for an extra confirmation.",
      },
      {
        type: "h2",
        text: "Quick checklist",
      },
      {
        type: "ul",
        items: [
          "SSH key on the source server",
          "Source type = Database dump (not Docker volume)",
          "Docker exec if the DB lives in a container",
          "Test connection once",
          "Cron + retention so disks don’t fill forever",
        ],
      },
      {
        type: "callout",
        text: "Want off-box storage next? See Database dumps to S3 — same dump source, To = S3 profile (MinIO, R2, B2, or AWS).",
      },
    ],
  },
  {
    slug: "failure-webhooks-discord-ntfy-kuma",
    title: "Failure webhooks: Discord, ntfy, and Uptime Kuma",
    description:
      "Wire LazyBackup’s backup.failed webhook to Discord, ntfy, or an Uptime Kuma push monitor—using the built-in presets and {{tag}} templates.",
    date: "2026-08-12",
    dateLabel: "Aug 12, 2026",
    readingMinutes: 7,
    tags: ["howto", "webhooks", "ops"],
    cover: {
      src: "/screenshots/settings.png",
      alt: "LazyBackup Settings — where failure webhooks are configured",
    },
    body: [
      {
        type: "p",
        text: "Cron backups fail quietly if nobody is watching History. LazyBackup can POST (or GET) a failure notification when a job ends badly — one URL under Settings → Notifications, optional headers and body templates, and presets for the tools homelab operators already run. The same webhook also sends overdue alerts, verification failures, restore-test failures and failed-restore alerts.",
      },
      {
        type: "callout",
        text: "Empty webhook URL = notifications off. HTTPS is required; http:// is allowed only for localhost / private LAN hosts. Presets fill the form only—review the placeholders, send a test, then click Save webhook settings.",
      },
      {
        type: "h2",
        text: "Where it lives",
      },
      {
        type: "ol",
        items: [
          "Open Settings → Notifications",
          "Find Failure webhook (method, URL, headers, body)",
          "Pick a preset or start from Default JSON—it fills the form, nothing is saved yet",
          "Send test notification (it uses the values on screen), then click Save webhook settings",
        ],
      },
      {
        type: "img",
        src: "/screenshots/settings.png",
        alt: "LazyBackup Settings — failure webhooks are configured under Notifications",
        caption: "Settings holds the webhook URL once for the whole instance—not per backup.",
      },
      {
        type: "h2",
        text: "Tags you can use",
      },
      {
        type: "p",
        text: "URL, headers, and body support {{tag}} placeholders. Unknown tags are left as-is. In URLs, values are URI-encoded so query strings stay valid.",
      },
      {
        type: "ul",
        items: [
          "{{event}} — backup.failed, backup.overdue, backup.verify_failed, backup.restore_test_failed, restore.failed or instance.startup_failed",
          "{{title}} — short event label, e.g. Backup failed or Restore failed",
          "{{backupName}} — job name (may be empty)",
          "{{configId}} / {{historyId}} — IDs for deep links or log correlation (for verifications and restore tests, historyId carries the verify id)",
          "{{errorMessage}} — failure text from the run",
          "{{endedAt}} — ISO timestamp",
          "{{retryAttempts}} — retries used by a scheduled-run failure chain",
          "{{restoreId}} / {{restoreTarget}} — restore failures only",
        ],
      },
      {
        type: "p",
        text: "If the body template is empty on POST/PUT, LazyBackup sends the built-in JSON payload:",
      },
      {
        type: "code",
        lang: "json",
        code: `{
  "event": "backup.failed",
  "backupName": "Daily DB",
  "configId": "…",
  "historyId": "…",
  "errorMessage": "…",
  "endedAt": "2026-08-12T12:00:00.000Z"
}`,
      },
      {
        type: "h2",
        text: "Discord",
      },
      {
        type: "p",
        text: "Create an Incoming Webhook in your Discord channel (Channel settings → Integrations → Webhooks). In LazyBackup, choose the Discord preset, replace the URL with yours, then Save webhook settings.",
      },
      {
        type: "code",
        lang: "text",
        code: `Method: POST
URL:    https://discord.com/api/webhooks/ID/TOKEN
Header: Content-Type: application/json`,
      },
      {
        type: "p",
        text: "Preset body (you can edit the content string):",
      },
      {
        type: "code",
        lang: "json",
        code: `{
  "content": "**{{title}}:** {{backupName}}\\n\`\`\`{{errorMessage}}\`\`\`\\n_History:_ \`{{historyId}}\` · {{endedAt}}"
}`,
      },
      {
        type: "h2",
        text: "ntfy",
      },
      {
        type: "p",
        text: "ntfy is a simple topic publish. Use the public ntfy.sh service or your own server. The preset sets Title / Priority / Tags headers and a plain-text body.",
      },
      {
        type: "code",
        lang: "text",
        code: `Method:  POST
URL:     https://ntfy.sh/your-topic
Headers:
  Title: LazyBackup failure
  Priority: high
  Tags: warning,backup
Body:    {{backupName}}: {{errorMessage}}`,
      },
      {
        type: "p",
        text: "For a private topic, add an Authorization header (or ntfy’s token header) in the headers field—line format Name: value, or a JSON object.",
      },
      {
        type: "h2",
        text: "Uptime Kuma push monitor",
      },
      {
        type: "p",
        text: "Create a Push monitor in Kuma and copy the push URL. The Kuma preset uses GET with status=down and the error in msg—so a failed backup flips the monitor down with context.",
      },
      {
        type: "code",
        lang: "text",
        code: `Method: GET
URL:    https://kuma.example.com/api/push/TOKEN?status=down&msg={{errorMessage}}&ping=
Body:   (unused for GET)`,
      },
      {
        type: "callout",
        text: "This fires only on failure—it does not heartbeat on success. Pair with Kuma’s own push heartbeat (or an external cron ping) if you need “backup didn’t run” detection, not just “backup failed.”",
      },
      {
        type: "h2",
        text: "Also in the preset list",
      },
      {
        type: "ul",
        items: [
          "Telegram — Bot API sendMessage; replace BOT_TOKEN and CHAT_ID",
          "Slack — Incoming webhook with a text field",
          "Default JSON — empty body template → built-in backup.failed object",
        ],
      },
      {
        type: "h2",
        text: "Quick checklist",
      },
      {
        type: "ul",
        items: [
          "HTTPS URL (or LAN http)",
          "Preset that matches your tool, then replace placeholders",
          "Send test notification before you trust cron",
          "Status posture will nag if webhooks are still empty—optional but useful",
        ],
      },
      {
        type: "callout",
        text: "One webhook for the instance. When a job fails, LazyBackup fills the tags and fires—Discord channel, phone via ntfy, or a red Kuma monitor.",
      },
    ],
  },
  {
    slug: "database-dumps-to-s3",
    title: "Database dumps to S3 (MinIO, R2, B2)",
    description:
      "Sequel to the Docker database guide: land Postgres/MySQL/MariaDB .sql.gz dumps on S3-compatible storage—MinIO, Cloudflare R2, Backblaze B2, or AWS.",
    date: "2026-08-12",
    dateLabel: "Aug 12, 2026",
    readingMinutes: 6,
    tags: ["howto", "database", "s3"],
    cover: {
      src: "/screenshots/db-dump-form.png",
      alt: "Database dump backup form — destination can be an S3 profile",
    },
    body: [
      {
        type: "p",
        text: "The Docker database post ends with a .sql.gz on this host or another server. Off-box object storage is the usual next step: keep dumps off the app VPS, version them cheaply, and restore by downloading first. LazyBackup treats S3-compatible profiles as first-class To endpoints—same database dump source, different destination.",
      },
      {
        type: "callout",
        text: "Start from Easily back up a Docker database if you still need the dump source wired. This post assumes you can already produce a logical dump; we only change where it lands.",
      },
      {
        type: "h2",
        text: "Step 1 — Add an S3 profile",
      },
      {
        type: "p",
        text: "Open Connections → S3 and choose Add S3 profile. Fill endpoint, region, bucket, access key, and secret. For MinIO, Cloudflare R2, and Backblaze B2, enable Force path-style URLs when the provider expects it—LazyBackup’s form exposes that toggle.",
      },
      {
        type: "ul",
        items: [
          "MinIO — your https://minio.example.com (or :9000) endpoint + path-style",
          "Cloudflare R2 — R2 S3 API endpoint for the account/bucket; path-style as documented by Cloudflare",
          "Backblaze B2 — S3-compatible endpoint for the bucket’s region",
          "AWS S3 — standard regional endpoint; path-style usually off",
        ],
      },
      {
        type: "p",
        text: "Use Test connection on the profile before you point jobs at it; the result stays on the page with a copyable error. Secrets never come back in GET responses—leave the secret blank on edit to keep the stored value.",
      },
      {
        type: "h2",
        text: "Step 2 — Database dump → S3 prefix",
      },
      {
        type: "p",
        text: "Create or edit a backup. Keep Source type = Database dump (Postgres / MySQL / MariaDB; native or Docker exec). Set To → S3, pick the profile, and choose a prefix (destination path field)—for example backups/app-db/ or prod/postgres/.",
      },
      {
        type: "img",
        src: "/screenshots/db-dump-form.png",
        alt: "Database dump From → To form",
        caption: "Same dump form as the Docker guide—switch To from This host to an S3 profile.",
      },
      {
        type: "code",
        lang: "text",
        code: `From:  Server (or local) → Database dump → .sql.gz
To:    S3 profile → prefix e.g. backups/app-db/
Relay: via the LazyBackup host (dedup streams into the chunk store; otherwise upload after dump)`,
      },
      {
        type: "p",
        text: "S3 transfers always relay through the LazyBackup host: the dump lands in the host temp dir first, or with deduplication enabled streams straight into the chunk store (about two ~16 MiB packs of temp space). There is no direct server→bucket pipe that skips the host.",
      },
      {
        type: "h2",
        text: "Step 3 — Retention and encryption",
      },
      {
        type: "ul",
        items: [
          "Deduplicate storage — on by default for new S3 backups; chunks are stored once under the prefix's .lazybackup-chunks/ and each run writes only new chunks plus an <archive>.chunks.json manifest",
          "File retention — age + min-keep on the destination prefix so old dumps are deleted from the bucket",
          "Versioning — timestamped sub-prefixes if you prefer snapshot folders over flat dump files",
          "age encryption — optional enableEncryption so the object is ciphertext before upload (needs an active key in Settings → Encryption)",
        ],
      },
      {
        type: "p",
        text: "Validate before run is useful here: it probes SSH/DB and the S3 profile without uploading a dump. Open the backup detail → Validate; the last result sticks until you edit the job, and a failed check also shows on the backup card.",
      },
      {
        type: "img",
        src: "/screenshots/history.png",
        alt: "History list with status filters and quick date ranges",
        caption: "History stores artifactPath as s3://bucket/key when the dump landed on object storage.",
      },
      {
        type: "h2",
        text: "Restore from S3",
      },
      {
        type: "p",
        text: "From History → Restore on a successful database run, LazyBackup resolves the artifact from S3 first (for a deduplicated run, the chunks its manifest names are read and verified), then pipes into psql/mysql (native or docker exec). The restore dialog shows the run and target and warns that existing objects may conflict or be overwritten. Encrypted .age objects decrypt with vault identities automatically.",
      },
      {
        type: "h2",
        text: "Quick checklist",
      },
      {
        type: "ul",
        items: [
          "S3 profile tested (endpoint, bucket, keys, path-style if needed)",
          "Source = Database dump (not a volume tarball)",
          "To = S3 + prefix you’re happy to retain/delete",
          "Validate once, then cron + retention",
          "Optional: age encrypt before land; failure webhook if the upload path breaks",
        ],
      },
      {
        type: "callout",
        text: "Same From → To model: dump on the source, land on MinIO/R2/B2/AWS. No custom sync script—just a profile and a prefix.",
      },
    ],
  },
];

export function getPost(slug: string): BlogPost | undefined {
  return posts.find((p) => p.slug === slug);
}

export function getAllPosts(): BlogPost[] {
  return [...posts].sort((a, b) => (a.date < b.date ? 1 : -1));
}

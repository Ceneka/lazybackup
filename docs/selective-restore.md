# Browse files and selective restore

History → open a successful **path** or **Docker volume** run → **Browse files**
(or **Browse files** on the backup page, which opens the latest run whose files
are still stored) lets you inspect the backup without restoring it: navigate folders, search,
download individual files (or a tar.gz of a selection) and restore only the
selected files/folders. Database dumps, Git mirrors and LazyBackup instance
archives are not browsable this way (download the archive or use the normal
restore).

## Artifacts

- **Path trees** (plain rsync mirrors on local/SSH destinations and S3 path
  prefixes) are listed live, one directory at a time, using readdir/lstat,
  SSH, or S3 `ListObjectsV2` with `Delimiter=/`. Global search is bounded
  (200 directories, 20,000 entries, 5 seconds, 200 results) and reports when
  it stopped early. Symlinks are never followed outside the backup root: a
  symlink in any path component (including through SSH) is rejected in
  listing, search, download and restore validation. SSH folder/multi-path
  downloads are one remote `tar -czf -` stream of the validated selection
  (argv is explicitly bounded), not one exec per file. S3 tree downloads stage
  files with mode 0644 and directories 0755 (like the S3 path source) instead
  of 0600.
  S3 trees list, search, download and restore the files named by the run's
  `.lazybackup-tree-v1` object (see [Folders on S3](./features.md#folders-on-s3));
  runs of older versions show everything under the prefix.
- **Archives** (non-deduplicated `.tar.gz`/`.tar.gz.age` files and deduplicated
  `*.chunks.json` manifests) use a local, disposable member index cached at
  `<instanceDataDir>/cache/archive-index/indexes/<historyId>.ndjson.gz`
  (streamed gzip NDJSON, 0600, atomic write, bound to the run's artifact path
  and SHA-256; corrupt or stale indexes are rebuilt). It is never written to
  the destination and is removed when the history row/config is deleted, when
  the artifact is marked removed, and by the maintenance janitor (orphans,
  stale temps, 1 GiB LRU cap).
- Indexing runs in the background, one job per history id, and the API answers
  `202 {status:"indexing"}` (with progress when known) until the index is
  ready. A Bro Space recall that is not staged answers `202 {status:"waiting",
  recallId, message}`.

## Deduplicated backups

Deduplicated runs capture each chunk's plaintext size at landing in a local
disposable cache (`<instanceDataDir>/cache/archive-index/raws/<manifestSha256>.bin`,
best-effort — a failure never affects the backup). With those sizes, listing,
downloading or restoring a small file reads only the chunks covering its tar
header and data (every chunk is verified: unencrypted chunks by SHA-256 against
the chunk id, encrypted chunks by age authentication + gzip, and the size
against the table). The manifest SHA-256 from the history row anchors the
index. Older runs without a raw-size table are read sequentially once to build
it; the global `contentSha256` is only verified on a full stream (partial
reads rely on per-chunk verification + the anchored manifest). The frozen
manifest and pack-index formats are unchanged.

For Bro Space destinations, only the packs/indexes needed for the selected
files are recalled (the existing `waiting` flow). Non-deduplicated archives
from S3/Bro/SSH are downloaded with the existing SHA-256 verification and
filtered in one pass.

## Selective restore

- **Path and Docker volume archives** (plain or deduplicated, encrypted or
  not) are prepared as a temporary filtered `.tar.gz` containing only the
  selected members, re-emitted with their original headers (uid/gid, mode,
  mtime, raw name/link bytes, pax time records) and the archive root folder
  stripped. There is no entry for the destination root or unselected parent
  directories: existing ones keep their mode/mtime (and owner on extraction),
  missing ones are created with normal defaults; a new destination directory
  gets the default umask mode (not a `0700` temp directory). Deduplicated
  artifacts read only the raw range `[header start, data end]` of each
  selected member (plus hard-link targets); plain `.tar.gz` files are filtered
  in one sequential pass. A hard link whose target is not selected is emitted
  as a regular file with the target's content and metadata instead of failing.
  External symlinks follow the full-restore rules (dropped with a warning for
  path restores, kept for volume restores).
- That filtered archive is then written through the existing restore paths
  (`restorePathStreamLocal`/`restorePathStreamRemote`/`restorePathStreamS3`
  for paths, `restoreDockerVolume`/`restoreDockerVolumeLocal` for volumes):
  path restores verify the whole archive before touching the target, use a
  sibling temp directory + rename for a missing target, and merge in place for
  an existing directory; volume extraction preserves the existing volume root
  and existing ancestor directories' metadata.
- **Path trees** on local/SSH destinations restore with rsync `--files-from`
  (`--from0 --relative --recursive --no-implied-dirs`), so the destination
  root and existing parent directories are not overwritten. Relayed transfers
  (SSH → server, S3 → local/server) use the same selection list on the second
  leg instead of copying a staging directory root. The run snapshot's
  `preserveMetadata` is honoured on every rsync leg (`-H -A -X -S
  --numeric-ids`) with the same rsync capability checks as full restores.

## API

- `GET /api/history/:id/files?path=&search=&cursor=&limit=` — list a directory
  or search. Ready response: `{status:"ready", entries:[{name,path,type,size,
  mtime,mode,linkTarget?}], nextCursor, truncated?}`. Paths are relative to the
  backup root (the archive root folder of path backups is stripped). `limit`
  is 1–500 (default 100).
- `GET /api/history/:id/files/download?path=…&path=…` — one regular file
  returns its bytes; a folder or several paths return a streaming `tar.gz`.
  Downloads are always plaintext (even for encrypted backups).
  `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`.
  Add `check=1` to validate the selection without content: it returns
  `200 {status:"ready", filename, contentType, contentLength}`, the same
  `202 {status:"indexing"|"waiting"}` states, or the JSON error (used before a
  native browser download).
- `POST /api/history/:id/restore` accepts `includePaths: string[]` (1–1000
  relative paths, no absolute paths/`..`/NUL) for path and Docker volume
  backups. Selecting a folder includes everything below it; relative paths are
  preserved under the target, parent directories are created, only selected
  entries are overwritten and nothing else is deleted. Missing paths fail
  before the target is touched. Hard links whose target is not selected are
  restored as regular files when possible (otherwise the restore fails with a
  clear error before writing). Existing safety rules apply (archive-safety,
  external symlinks are kept/dropped as in full restores, forbidden targets,
  full validation before writing). `restore_runs.target_summary` records
  `selectionCount`.
- `read_only` API tokens receive `403` on the file listing/download routes (file
  names and contents are data).

## MCP

- `list_backup_files` (`historyId`, optional `path`, `search`, `cursor`,
  `limit`) — hidden from and refused for `read_only` tokens.
- `restore_history` accepts `includePaths` for path and Docker volume backups.

## UI

History detail → **Browse files** opens a dialog with breadcrumbs, folder
navigation, search, checkboxes, **Download** and **Restore selected…** (which
opens the existing restore dialog with the selection shown and sent as
`includePaths`). It shows indexing progress, Bro waiting, empty and error
states, and notes that downloads are always plaintext. **Download** polls
`?check=1` until ready (surfacing 202 progress, waiting messages and JSON
errors) and then starts a native browser download link using the session
cookie — downloads are never buffered in a `Blob`.

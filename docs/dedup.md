# Deduplicated storage

On by default for new backups (**Deduplicate storage**, API field `enableDedup`),
except folders landing on a local or SSH destination, which keep the browsable
hard-linked mirror; any backup can switch it on or off. Instead
of writing a fresh copy of the archive on every run, LazyBackup splits the
packed archive into content-defined chunks and stores each chunk once under
`<destination>/.lazybackup-chunks/`. A run writes only the chunks that are not
already at the destination — grouped into pack files with a small per-pack
index — plus a small `<archive>.chunks.json` manifest, which becomes the run's
artifact. Repeated trees, volume tarballs and database dumps with small row
changes shrink a lot; workloads with scattered random changes in previously
untouched blocks see little or no gain (the chunk store behaves like a normal
archive there).

Restore and download rebuild the original `.sql.gz`/`.sqlite.gz`/`.tar.gz`
archive transparently, so the rest of LazyBackup (restore targets, retargeting,
versioning, history) works unchanged. **Verify** inspects the store as a
background or scheduled job without restoring it and **Repair** salvages intact
data from damaged packs so the next backup can re-upload the rest (see
[Verifying a store](#verifying-a-store) and
[Repairing a store](#repairing-a-store)); for the threat model and how the
design compares with restic, Borg, Kopia and others see
[Trust model and comparison](./dedup-trust.md).

## Scope

- **Destinations:** this host (local), SSH servers, S3 and Bro Space peers.
  **Not** LazyBackup instance backups. Bro Space destinations are always
  encrypted; their packs, indexes and manifest are staged/uploaded as separate
  peer objects with sender-side delivery tracking, whole-pack recall restore,
  tombstone-based chunk GC, and Verify/Repair where the friend checks its own
  disk (see [Bro Space destinations](#bro-space-destinations)).
- **Sources:** Docker volumes, database dumps, Git mirrors and path backups. A
  path backup with dedup is packed as a single `.tar.gz` archive before
  chunking, so it is no longer a browsable/rsync mirror at the destination
  (`deleteExtraneous`, `--link-dest` and the unchanged-upload skip do not apply).
  For folder backups to local or SSH destinations, the standard mirror
  (hard-linked versions via `--link-dest`) is usually better: each version is
  browsable and unchanged files are deduplicated per file.
  Deduplicated path backups from **this host** or a **source server** are
  **incremental at the source** instead: the source is listed (metadata only),
  unchanged files whose metadata and chunks match the local catalog are reused,
  and only new/changed regular files are fetched, streamed as a deterministic
  tar archive with one member per entry (`tar-member-fastcdc-v1`), chunked and
  landed directly — no full-tree temp copy or temp `.tar.gz`. A source server
  needs **GNU find and GNU tar** (one `find -printf` listing and one streamed
  `tar -cf - -T -` fetch); otherwise the run logs `Incremental source listing
  unavailable (needs GNU find and tar): …; streaming a full tar from the source
  (no temporary copy)` and uses the **full-tar fallback** described below. S3
  path sources are incremental too (see **S3 sources** below).
  The per-backup catalog lives on this host at
  `<instanceDataDir>/cache/dedup-catalog/<configId>.ndjson.gz` (reset when the
  destination, archive root, chunker, chunk key, source identity or exclude
  patterns change; deleted with the backup config) and is written atomically
  only after the manifest lands. It never holds file contents, only metadata
  and chunk ids; see **Incremental catalog** below for its format. Source identity fields are `sourceKind`, `sourceServerId`
  (server id or null), normalized `sourcePath`, and normalized sorted
  `excludePatterns`; a linked copy uses the stable identity
  `linked-copy:<parentConfigId>` + the parent's destination base path (not the
  per-run version folder) and derives its archive root name from the parent's
  original source path. The listing happens before landing starts; if it is
  unavailable for incremental mode (missing GNU find/tar, source path is not a
  directory, a non-UTF-8 file name with an escaped example, or too many entries
  for the listing cap) the run logs `Incremental source listing unavailable…;
  streaming a full tar from the source (no temporary copy)` (connection errors
  report their real reason instead of claiming GNU tools are missing).
  **Full-tar fallback:** the source runs one plain `tar -cf -` of the folder
  (or of the single file) — GNU, BusyBox and BSD tar all work — compressed on
  the wire with `gzip -c` when the source has gzip (probed once; tar's own exit
  status is kept through a one-byte status file in `/tmp`) and gunzipped on
  this host; a local source runs the same tar as a child process. The stream
  is parsed here (ustar, GNU `L`/`K` long names, pax `x`/`g` records), exclude
  patterns are applied with the same matcher, sockets/fifos/devices are
  skipped and counted, and every kept entry is re-emitted through the same
  deterministic tar writer and root folder as the incremental path, so
  unchanged files produce the same chunks whichever way a run read them and
  restores are unchanged. Names and symlink targets are copied byte for byte
  (a non-UTF-8 name is never replaced by U+FFFD; excludes match its UTF-8
  decode). Hard links are stored as regular files: their data is not repeated
  in the stream, so after the main tar succeeded a second short pass runs one
  `tar -cf - <target>` per link and stores the data under the link's name. A
  single-file source becomes one member named after the root (the incremental
  layout). Every fallback run reads and sends every file (no catalog reuse;
  the catalog is left untouched), but nothing is staged: no temp tree or
  archive on this host or on the source, only the usual ~2 packs. The manifest
  is written only after tar exited successfully: exit 0 passes (stderr notices
  such as `socket ignored` are logged as warnings), exit 1/2 pass only when
  every stderr line is a `file changed as we read it` / `File shrank…` /
  vanished-file / socket notice (warned, kept as read), anything else fails
  with tar's stderr; sparse files (`S` / pax `GNU.sparse.*`) and unknown member
  types carrying data fail the run. Cancel kills the source tar. The log shows
  `Archive built from a full source tar stream (tar-member-fastcdc-v1)` and
  `Full source tar: N entries, N files (…) read, N excluded…; wire: gzip|uncompressed (…)`.
  Server fetch policy (GNU tar without `--ignore-failed-read`; stderr is
  captured up to 1 MiB): a file that vanished between listing and fetch is
  omitted from the archive with one warning line per file (first 20 names, then
  `and N more`), the run still succeeds (exit 2 is accepted only when every
  error is a vanished-file `No such file` line) and it is not catalogued; a
  file that changed while being read (`file changed as we read it`, `File
  shrank…`, exit 1) keeps the member as tar produced it, warns naming the
  file(s), and is not catalogued so the next run refetches it; permission
  denied, any other/unknown stderr error, unexpected/out-of-order/non-regular
  members, and any nonzero exit not fully explained by vanishing files fail the
  run with tar's stderr. Local fetches open the file, fstat the fd and build
  the tar header from those fd stats; ENOENT at open is treated as vanished;
  a file that shrank is zero-padded to the fstat size, a file that grew is read
  for exactly the fstat size, both warn and are not catalogued. Listing skips
  entries that vanish between readdir and lstat with a warning count, and
  hardlinked regular files are dereferenced and stored as separate files (the
  log prints `Hardlinks stored as separate files: N` when N > 0).
- **S3 sources:** a deduplicated path backup from an S3 prefix lists the
  prefix with ListObjectsV2 (key, size, ETag, LastModified) and builds the same
  tree the classic download did: keys are mapped exactly like the old
  download (folder markers ending in `/` skipped, empty/`.` segments
  collapsed, `..` escapes refused; a key that is both an object and a folder
  fails the run; when two keys map to one path the last listed key wins, as
  before, with a note in the log). Exclude patterns use the same
  rsync-compatible matcher as every other mode (the old S3 path passed them
  to GNU tar `--exclude`, whose glob rules differ slightly: `*` crosses `/`
  there and patterns match any trailing path). Directories are synthesized
  from the key prefixes. Headers are deterministic: files `0644`, folders
  `0755`, uid/gid 0, empty user/group names, mtime = LastModified seconds (a
  folder takes the newest mtime of its included descendants), and the archive
  root keeps the classic name, so restores are unchanged. Objects whose size,
  ETag and LastModified match the catalog (and whose chunks are all present)
  are reused without a GetObject; the rest are read with
  `GetObject IfMatch: <listed ETag>` and streamed as tar members — no temp
  folder, no temp archive. An object that changed after the listing (412) is
  backed up as it is now (the header comes from the response), warned and left
  out of the catalog so the next run reads it again; an object deleted after
  the listing (404) is skipped with a capped warning; any other S3 error, or a
  body that does not match its Content-Length, fails the run. Small objects
  (≤ 4 MiB) are prefetched with up to 3 requests in flight (plus the object
  being streamed) and at most 32 MiB buffered in memory, keeping archive order;
  larger objects stream when their turn comes. The catalog identity is
  `sourceKind` `s3`, `sourceServerId` = profile id + endpoint + bucket, the
  normalized prefix and the excludes, so moving the profile to another bucket
  resets it. The log shows `S3 source listing: N objects, M included (bytes),
  K excluded by patterns` plus the usual `Incremental source: …` line.
  Prefixes with more than 1,000,000 objects fall back to the classic staged
  transfer (`Incremental source listing unavailable: …; using full
  transfer`), as do linked copies whose source is an S3 tree.
- **Encryption:** compatible. Each chunk blob is age-encrypted with the active
  vault key and recovery recipients, and each pack index is age-encrypted to the
  same recipients (offsets/lengths reveal chunk boundaries). Restore decrypts
  transparently; a download of an encrypted deduplicated backup returns an
  `<archive>.age` file, like any other encrypted backup.
- **Linked copies:** a copy has its own `enableDedup` destination setting and
  can deduplicate its copy independently.
- **Server → server:** deduplicated runs always relay through this host.
- **Key rotation / recipients:** with encryption, chunk ids are derived from
  the active age identity, the backup config id and the recipient set (active
  key + recovery recipients). Changing the active vault key or the recovery
  recipients produces new ids, so deduplication restarts once (old chunks
  become unreferenced and are collected by GC); older backups stay restorable
  as long as their key(s) remain in the vault (retired/compromised keys are
  kept). Adding a recovery recipient re-encrypts new chunks to the full new
  set, so the recovery key alone can restore new runs.
- **Limits and paths:** an archive is capped at 4,194,304 chunks, about
  512 GiB of uncompressed archive content at the 128 KiB average chunk size
  (landing refuses larger archives; manifests are capped at 512 MiB, each
  stored chunk blob at 1 MiB, pack indexes at 8 MiB and 65,536 entries, and
  pack files at 64 MiB). New blobs are grouped into ~16 MiB pack files (sealed
  at 16 MiB or at the end of the run, so a pack is at most the target plus one
  blob). With dedup, a server, S3 or peer `destinationPath` must be
  normalized: no empty, `.` or `..` segments (a leading `/` or `~/` and
  trailing slashes are fine). Restore derives the store base from the manifest
  path, so other paths are rejected at save/run time.

## Git sources

Git backups keep one persistent bare mirror per normalized repository URL under
`<instanceDataDir>/cache/git-mirrors/<sha256(url)>/mirror.git` (override with
`GIT_MIRROR_CACHE_DIR`; without a file `DATABASE_URL` each run clones to a
temporary directory as before). Each run fetches incrementally
(`git remote update --prune`) under a per-repo in-process lock, then builds the
same `mirror.git/`-rooted archive from the mirror; GNU tar is invoked with
`--sort=name` when available (BusyBox tar in the Alpine image lacks it and
falls back silently). `gc.auto=0` disables automatic full repacks; once a mirror
has more than 16 packs, a `git repack --geometric=2 -d` folds small packs into
a geometric progression instead of a full `git gc` repack. Deleting a Git
repository or changing its URL removes the cached mirror; manually deleting
the cache directory is always safe (the next run re-clones).

With dedup enabled, the updated mirror is not packed into a temporary
`.tar.gz`: it is listed and streamed as tar members (`tar-member-fastcdc-v1`,
root `mirror.git/`, same archive name) through the incremental source producer,
while the mirror lock is held for the whole update + listing + read + upload
(other backups of the same URL wait). Files whose metadata matches the local
catalog (`sourceKind` `git`, source path = the mirror directory) are reused
without being read, so old packfiles that the geometric repack leaves alone
cost nothing after the first run. The mirror is read in **strict** mode: a file
that vanishes, or changes after it was listed or while it is read, fails the
run (`Git mirror changed while it was being backed up: …`) instead of being
skipped or padded. The materialized archive is the same `mirror.git/`-rooted
`.tar.gz`, so restores and downloads are unchanged. The first deduplicated Git
run after this change uploads mostly new chunks once (the chunker changes from
`fastcdc-gear32-v1`); older manifests stay restorable. A mirror that cannot be
listed (a ref name that is not valid UTF-8) falls back to the staged archive
with `Incremental source listing unavailable: …; using full transfer`.

Dedup matters here because the chunker sees the uncompressed tar stream, whose
bytes include the pack files: rewriting a pack changes many chunks. Benchmark
(`scripts/bench-git-mirror-dedup.ts`, real LazyBackup history, 11 consecutive
backups) shows a fresh clone per run or a forced `git gc` every run re-packs
everything and reaches only ~0–25% cumulative dedup, while a persistent mirror
with incremental fetches reaches ~59–71% (new chunks ~1–2 MiB per incremental
run vs ~2–4 MiB, and fetch ~1.4–1.7× faster than a fresh clone). Running
`repack --geometric=2 -d` after every fetch keeps the mirror's tar smaller
(~10.5 MiB vs ~14.2 MiB in the benchmark) but the pack rewrites drop dedup to
~31–54%; gating it behind the >16-pack threshold keeps the cost occasional
while bounding mirror growth. Prefer the persistent mirror (default when
`DATABASE_URL` is a file) for Git backups with dedup enabled.

## Incremental catalog

The catalog is a local cache on the LazyBackup host, not part of the
destination format: deleting it only makes the next run read every file again.
It lives at `<instanceDataDir>/cache/dedup-catalog/<configId>.ndjson.gz` and is
gzip'd newline-delimited JSON (several gzip members, one per ~4 MiB of lines;
`zcat` reads it):

```text
{"format":"lazybackup-dedup-catalog","version":3,"algorithm":"tar-member-fastcdc-v1","refMode":"id","sourceKind":"local","sourceServerId":null,"sourcePath":"/srv/data","excludePatterns":["*.log"],"rootName":"data","destinationKey":"local:/backups/data","keyFingerprint":"plain"}
{"path":"docs/a.txt","size":5,"mtime":"1700000000.123456789","ctime":"1700000000.123456789","ino":"42","mode":420,"uid":1000,"gid":1000,"uname":"alice","gname":"staff","refs":2,"data":"<base64>"}
{"more":"<base64>"}
{"end":true,"files":1,"refs":2}
```

- **Header:** the catalog identity (see above) plus `refMode`. A chunk ref is
  packed as `rawSize` (u32 little-endian) + the 32-byte chunk id (36 bytes,
  `refMode: "id"`, unencrypted: the id is the plaintext sha256), or + the
  32-byte plaintext sha256 as well (68 bytes, `refMode: "id+sha256"`,
  encrypted: ids are keyed HMACs).
- **File lines:** one per regular file of the last successful run, in strictly
  increasing UTF-8 byte order of `path` (the order the run lists the source),
  with the metadata that must match for reuse, the file's total `refs` and the
  first ≤ 65,536 packed refs in base64 `data`. A file with more refs continues
  on `{"more":…}` lines of ≤ 65,536 refs each, so no line exceeds a few MB
  (lines over 8 MiB are refused).
- **Trailer:** file and ref counts, checked on top of gzip's CRC, so a
  truncated or edited catalog is detected.
- **Reading and memory:** a run streams the catalog (gunzip → bounded line
  splitter) and merge-joins it with its sorted listing, so neither file is ever
  held whole: no per-file map, no JSON object per ref. Only the refs of files
  it reuses are kept, packed (36 or 68 bytes each) until they are landed, and
  the refs of fetched files join them as they are chunked; the new catalog is
  written from that buffer and the listing after the manifest landed (temp file
  → fsync → rename, 0600). Any parse error, order or count mismatch, over-long
  line, bad base64 length or missing trailer discards the whole catalog (the
  run logs `catalog unreadable (…); fetching all files`).
- **Size:** there is no file-size cliff; the only bound is 4,194,304 refs per
  catalog (and per file), the same cap a single archive manifest has. About
  48–92 bytes of base64 per chunk ref plus the metadata per file; a 1M-file,
  4M-chunk tree is a ~140 MB catalog unencrypted (~270 MB encrypted).
- **Older catalogs:** the v2 single-JSON `<configId>.json.gz` written by
  v0.9.1 is not converted; a run that finds one logs `catalog reset (older catalog
  format (v2)); fetching all files` and the first v3 write removes it. Config
  delete and the maintenance janitor remove both names and stale catalog temp
  files (`.<name>.<hex>.tmp`, older than 1 h).

## Layout

`<base>` is the backup's destination path (or S3 prefix). Chunks always live at
the base; the manifest sits where the archive would have landed:

```
<base>/.lazybackup-chunks/packs/<packId>.pack    # concatenated chunk blobs
<base>/.lazybackup-chunks/index/<packId>.idx     # plain pack index JSON
<base>/.lazybackup-chunks/index/<packId>.idx.age # encrypted pack index JSON
<base>/<archive>.chunks.json                     # manifest (versioning off)
<base>/<version>/<archive>.chunks.json           # manifest (versioning on)
```

- `<packId>` is the lowercase SHA-256 of the whole pack file. A pack is the
  blobs of one landing run concatenated back to back: each plain blob is one
  complete gzip member of the raw chunk (what a loose `.gz` chunk would be),
  each encrypted blob is one complete binary age file whose plaintext is that
  gzip member. Extracting `length` bytes at `offset` yields one blob, and
  concatenating blobs (decrypted if needed) in manifest order is a valid
  multi-member `.gz` stream.
- Each pack has one strict JSON index mapping chunk ids to `[offset, length]`
  ranges (`index/<packId>.idx` for plain stores, `index/<packId>.idx.age` for
  encrypted stores: the whole index JSON is age-encrypted to the same
  recipients as the blobs):
  `{"format":"lazybackup-chunk-index","version":1,"pack":"<packId>","packSize":123456,"encryption":"none","chunks":[["<id>",0,40123],["<id>",40123,39811]]}`.
  Offsets are contiguous starting at 0, the last end equals `packSize`, ids are
  unique within an index, and the index encryption matches its suffix (`none`
  for `.idx`, `age` for `.idx.age`).
- Temp files use `packs/.tmp-<rand>` / `index/.tmp-<rand>` and are never
  listed; GC sweeps stale temps.
- **Object budget:** each pack costs two objects (`packs/<packId>.pack` and
  `index/<packId>.idx[.age]`). A typical daily run that adds one pack writes
  those two plus its small manifest — about 3 objects per run — instead of one
  object per chunk.
- Each chunk is the gzip-compressed content-defined piece of the raw archive
  stream (FastCDC `fastcdc-gear32-v1`, 64 KiB min / 128 KiB average / 512 KiB
  max; or `tar-member-fastcdc-v1` for incremental path backups, below).
  Unencrypted chunk ids are the SHA-256 of the raw chunk bytes; encrypted chunk
  ids are HMAC-SHA256 with a per-config key derived from the active age
  identity, so names and ids reveal nothing to the storage provider.
- `tar-member-fastcdc-v1` (additive extension, same FastCDC v1 cuts and
  parameters): the raw stream is a tar archive and every tar member — all its
  header blocks (including GNU `L`/`K` long-name pseudo-members), data and
  padding — is chunked independently, with a forced cut at the member end (a
  member shorter than min is one chunk). The final 1024-byte end-of-archive
  marker is its own last chunk. Unchanged files therefore keep identical chunks
  no matter what changed elsewhere; pack/index formats are unchanged.

## Manifest format (v2)

The manifest is strict JSON. Only version 2 is accepted; unknown fields, other
versions or unsafe paths are rejected and make the backup non-restorable.

```json
{
  "format": "lazybackup-chunks",
  "version": 2,
  "createdAt": "2026-12-16T03:00:00.000Z",
  "archive": "web.sql.gz",
  "encoding": "gzip-members",
  "encryption": null,
  "chunker": {
    "algorithm": "fastcdc-gear32-v1",
    "min": 65536,
    "avg": 131072,
    "max": 524288
  },
  "store": ".lazybackup-chunks",
  "packs": ["<packId>", "…"],
  "chunks": ["ab12cd…", "ef34ab…"],
  "rawSize": 123456789,
  "contentSha256": "9f86d0…"
}
```

- `archive` — original archive file name; `encoding` is always `gzip-members`.
- `store` — chunk directory relative to the manifest's folder:
  `.lazybackup-chunks` for a manifest at the base, `../.lazybackup-chunks` for a
  manifest inside a version folder.
- `packs` — **required** sorted, unique pack ids that held the manifest's
  chunks when it was written (reused chunks: the pack where landing found them;
  new chunks: their new pack). The parser enforces lowercase hex ids, ascending
  sorted order, no duplicates, at most 4,194,304 entries and no more entries
  than `chunks`. It is a hint only: materialize and GC still resolve chunk ids
  through the pack indexes, so the list may become stale after a repack. It
  exists so a Bro Space restore can find the indexes/packs it needs when the
  sender's local catalog is gone.
- `chunks` — ordered chunk ids; concatenating them in this order reconstructs
  the archive. Chunk ids are resolved to pack ranges through the store's pack
  indexes.
- `chunker.algorithm` is `fastcdc-gear32-v1` or `tar-member-fastcdc-v1`
  (exact parameters are validated for each id).
- Unencrypted manifests include `rawSize` (bytes of the raw archive stream
  before chunk-level gzip) and `contentSha256`, verified on restore. For
  `fastcdc-gear32-v1`, `contentSha256` is the SHA-256 of the whole raw stream;
  for `tar-member-fastcdc-v1` it is the SHA-256 of the concatenation of each
  chunk's 32-byte plaintext SHA-256 digest, in manifest order (`rawSize` is
  still the sum of the chunk plaintext sizes). The same values live in `sealed`
  when encrypted.
- Encrypted manifests (`"encryption": "age"`) omit `rawSize` and
  `contentSha256` and carry `sealed` instead: base64 of an age-encrypted JSON
  payload `{ "contentSha256": …, "rawSize": … }` addressed to the vault
  recipients. Chunk ids stay in the clear (as keyed HMACs) so GC can find the
  indexes and check live references, while the pack indexes are encrypted with
  the same recipients.

The v2 format, pack/index layout, `fastcdc-gear32-v1` and
`tar-member-fastcdc-v1` parameters and the chunk id derivation are permanent:
changing the chunker or manifest schema requires a new algorithm id or manifest
version, not an edit to existing data. Never modify files inside
`.lazybackup-chunks/` by hand.

## Retention and garbage collection

Version and file retention work on manifests like any other archive (they are
listed/deleted as files in version folders). If
versioning or dedup is switched off later and mirror deletes (`rsync --delete`)
are on, the version folders, manifests and `.lazybackup-chunks/` are kept.
After retention, each run runs a
best-effort, conservative pack GC on the destination only when dedup is
enabled or the config still has history runs whose snapshot enabled dedup
(e.g. after switching dedup off). A destination that never used dedup is never
touched:

- It reads every manifest at the base and in version folders (`depth 1–2`). If
  **any** manifest cannot be read or parsed, GC skips the whole destination and
  deletes nothing (an unreadable manifest may reference chunks).
- It reads and parses every pack index (decrypting `.idx.age` with vault
  identities resolved only when encrypted indexes exist). If any index cannot
  be read/decrypted/parsed, if encrypted indexes exist without identities (or
  the vault key is missing), or if an index's pack size does not match the
  listed pack, GC skips the destination and deletes nothing. If a manifest
  references a chunk with no usable location in an index whose pack exists with
  the right size, GC also skips.
- A live chunk with duplicate locations (the same id in two packs) uses the
  lexicographically smallest pack id as its canonical location.
- Only objects older than **1 hour** are deleted: packs with an index and zero
  live bytes (their index is deleted first, then the pack), packs without any
  index (orphans of a cancelled run), indexes whose pack is missing, and stale
  temp files. A pack with any live chunk is kept (unreferenced chunks sharing
  that pack stay until a future repack). Deletions are logged as
  `Chunk GC: removed N pack(s) and M index(es) (size)`. GC errors are warnings,
  not run failures.

A `lost+found` folder at the destination root (created by the filesystem on a
dedicated disk, readable only by root) is ignored by exact name on local and SSH
destinations; any other folder that cannot be read still makes GC skip. When GC
is skipped on several runs in a row, the run log says so from the second one and
Status shows **Deduplicated storage is not freeing space** from the third, with
the reason. Right before the manifest is written, the run lists the store again
and fails if a pack or index it needs has disappeared, instead of recording a
backup that could not be restored.

After the deletion pass (only when GC was not skipped), GC may repack or
consolidate packs:

- **Candidates:** live packs older than the GC minimum age (1 hour for a run)
  that are more than 50% dead bytes (`packSize - liveBytes > packSize / 2`), or
  small packs (`packSize < packTargetBytes / 4`) when at least 8 such small
  packs of the same encryption mode exist. Plain and age-encrypted blobs are
  never mixed in one pack.
- **Repack:** canonical live blobs are read with range reads (contiguous ranges
  merged), verified (plaintext chunk hash or age AEAD + gzip member) and
  copied as-is into new packs — an encrypted blob is already a self-contained
  age file, so there is no decrypt/re-encrypt — using the same pack builder,
  target (16 MiB) and naming as landing. A corrupt chunk aborts the whole
  repack (logged in `repackSkippedReason`; old packs are left untouched)
  instead of entering a new pack under a fresh valid hash. New indexes are
  age-encrypted to the current vault recipients for encrypted stores. At most
  `repackMaxReadBytes` (default 256 MiB) of pack data is read/re-written per GC
  run; `repack: false` disables repack and consolidation entirely. Recipients
  are resolved lazily only when encrypted repack candidates exist; if that
  fails or returns none, only repack is skipped (`repackSkippedReason`) and
  deletions still apply.
- **Order and crash safety:** all new packs and then their indexes are uploaded
  before any old index or pack is deleted; old indexes are deleted before the
  old packs. A crash after a new index is uploaded but before the old pack is
  deleted leaves the same chunk id in two packs; the canonical rule keeps one
  copy (smallest pack id) and the next GC removes the other. The GC line reports
  `repacked N pack(s) into M (size)` alongside deletions and stays quiet when
  nothing happened (`repackedPacks`, `repackWrittenPacks`, `repackedBytes` in
  the result).

Because the store lives at the destination base, deleting the whole destination
path (or changing it) leaves old packs behind; remove
`<base>/.lazybackup-chunks` manually only after all manifests under that base
are gone.

## Bro Space destinations

Deduplicated storage works on Bro Space peers with the normal mailbox/direct
protocols; backup and restore need no receiver changes. Each run stages
(mailbox) or uploads (direct) its packs, one index per pack and the manifest as
separate objects under `<destinationPath>/.lazybackup-chunks/` and the version
folder. A typical daily run adds about 3 objects (one pack, its index, the
manifest). Verify needs a friend app that supports object checks (see
[Verifying a store](#verifying-a-store)).

- **Catalog:** the sender keeps `<BACKUP_STORAGE_PATH>/peers-dedup/<peerId>/<sha256(base)[0..16]>/`
  with copies of every index and manifest uploaded to that peer destination
  (never pack data). Pack indexes/manifests are read from there for landing,
  restore and GC; the catalog is removed with the peer and a removed manifest's
  copy is dropped with its version/history/config deletion.
- **Delivery:** every staged/uploaded object is recorded in `peer_run_objects`
  before it touches the mailbox or peer, so an interrupted run's objects are
  tracked and removed by failed-run cleanup (unacknowledged direct uploads
  included). A mailbox run stays `mailboxPending` (delivery state `waiting`)
  and fires the success ping only once every pack, index and manifest has been
  verified and ACKed (in any order). History detail exposes
  `deliveryProgress: { delivered, total }` while waiting, and `GET /api/peers`
  counts pending runs (one dedup run is one pending backup, however many
  objects it has). Direct uploads are ACKed as they are stored.
- **Restore and download:** the manifest is read from the catalog and verified
  against `artifactSha256` before parsing (or, after a disaster/reinstall, fetched
  from the friend via staging → mailbox recall → direct GET and saved back to
  the catalog). Chunk locations come from the catalog's indexes; if any manifest
  chunk has no location there, each missing index listed by the manifest's
  `packs` hint (`index/<packId>.idx.age`) is fetched the same way, validated by
  age authentication + the strict parser (`index.pack === packId`) and saved to
  the catalog, then locations are resolved again.
  Whole needed packs are then read from a still-staged copy, downloaded
  directly (SHA-256 verified against the pack id), or recalled from the friend
  via one `peer_recalls` row per pack (`expected_sha256 = packId`; large packs
  upload in 4 MiB chunks). If any needed pack is not ready, restore/download
  returns HTTP 202 with `Waiting for <friend> to send X of Y packs`; ready
  spools are consumed only once every pack is ready, then a small local temp
  store materializes (stages or streams) the archive exactly like local/S3/SSH
  destinations (verifying the manifest, chunk hashes and content hash).
  `decrypt: false` downloads re-encrypt to `<archive>.age`; temp files and
  consumed spools are removed on success and failure.
- **Reused packs:** before the manifest is staged, every pack or index it names
  that is still staged from an earlier run is tracked for this run too. The
  sender catalog only offers indexes whose pack was delivered or is still staged;
  after a disconnect or re-pair, indexes from before it are left out until the
  friend's inventory confirmed their packs (`peers.stored_state_unverified_since`).
- **Peer GC:** after the normal history-driven peer retention, when the config
  uses dedup or has dedup history, `gcChunkStore` runs on the peer chunk store
  with `repack: false` (repacking would mean recalling packs) and the usual 1 h
  grace. Live manifests are the config's successful, non-removed dedup history
  rows (excluding manifest keys queued for or ACKed as deleted) plus the
  current run's manifest, which is in the catalog before its success row is
  written. Dead packs/indexes are deleted through the peer transport (mailbox
  tombstones or direct DELETE), never while an open recall references the pack
  or its index; staged copies are removed and catalog indexes dropped. Removing
  a dedup manifest (retention or History/config delete) also drops its catalog
  copy and the run's tracking rows. Peer stores never repack, so live packs
  with some dead chunks are kept until future runs or manual cleanup. Because
  repacking is disabled on peers, chunks that recur in every run (the
  end-of-archive marker, unchanged directory headers, unchanged files) keep the
  oldest pack holding them alive, so dead data sharing those packs is not
  reclaimed on the peer.
- **Verify and repair:** Verify reads the sender catalog (manifests and parsed
  indexes) against live history manifests, then asks the friend's app to
  inspect each delivered object on its disk: existence and size for a quick
  check, plus SHA-256 for a deep check or packs already known damaged. Mailbox
  peers receive checks through `work` and answer `POST /api/peers/agent/check`;
  direct peers use `POST /api/peers/store/check` synchronously. Only results
  cross the link, never backup data. The friend's app must announce
  `object-check` in its status ping (direct peers fail with the same clear
  update message if the endpoint is missing). Repair on a peer re-uploads a
  lost/damaged index or manifest from a good local catalog copy, deletes or
  tombstones damaged packs and their indexes on the friend (skipping anything
  under an open recall), and for a pack missing there only drops the local
  catalog index so a disk that was not mounted can bring it back; nothing is
  deleted on the friend for a missing pack. The next backup uploads the lost
  chunks again. The hash is computed by the friend's program: this catches disk
  failures and lost objects, not a lying friend or app; only a restore proves
  the data.

## Operational notes

- **Temp space:** packs are built in the host temp dir (`os.tmpdir()`,
  `lazybackup-dedup-land-*`), at most ~2 packs at a time (~34 MiB). Docker
  volume and database backups **stream** the producer's gzip output (the
  alpine `tar czf -`, `pg_dump | gzip`, `mysqldump | gzip`, the SQLite
  snapshot's gzip) straight into the chunker, so no full `.tar.gz`/`.sql.gz`
  is written to the temp dir (a SQLite source still needs its database-sized
  snapshot). The stream only counts as complete once the producer exited 0
  (for remote dumps, the pipeline status covers the dump stage) and the
  archive self-test passed; otherwise the run fails before the manifest is
  written and the uploaded packs are swept by GC. When the temp dir has at
  least max(2 × the backup's last successful run, that size + 1 GiB) free, the
  archive is staged first instead, so the dump finishes at source speed rather
  than upload speed (streaming paces the dump to the upload and to the
  bandwidth limit, keeping the source transaction open longer). Every run logs
  the decision (`Deduplicated landing: streaming …` / `… staging …`);
  `DEDUP_ARCHIVE_STAGING=stream|stage` forces either mode. Git mirrors and
  local/SSH path sources are streamed as tar members (only new or changed
  files are read; the Git mirror itself lives in the instance data dir, not in
  the temp dir); when the listing is unavailable, local/SSH path sources
  stream one full `tar -cf -` instead (full-tar fallback, no staging). S3
  path sources stream changed objects as members too; archive linked copies
  into a non-deduplicated destination still stage their archive. The run's
  disk preflight knows this: a streamed deduplicated run only warns
  (`Low disk space: …`) when the temp dir has less than 256 MiB free (up to
  three packs of at most 64 MiB in flight), and a local destination is
  checked against twice the new data the last run stored (manifest + new
  packs) rather than twice the archive. The temp dir is `os.tmpdir()`
  (`TMPDIR`); see [Temp directory](configuration.md#temp-directory-tmpdir)
  to move it.
- **Restore, download and linked copies:** the manifest is planned first
  (manifest hash, sealed metadata, every chunk resolved to a pack range;
  missing chunks, unreadable indexes or missing identities fail here, before a
  byte is read), then the archive is either staged in the temp dir (one read
  of the chunk store) or **streamed** from it. `DEDUP_ARCHIVE_STAGING` decides
  as for backups: `auto` stages only when the temp dir has at least
  max(2 × the stored archive, archive + 1 GiB) free (2 × for an encrypted
  download, which writes plain + `.age`); one `Deduplicated restore|download|linked copy: …`
  line names the decision. The stream verifies every chunk before emitting it
  and holds the last chunk back until the total raw size and `contentSha256`
  matched, so a failed stream always delivers fewer bytes than the archive.
  Database (non-SQLite) and Docker volume restores read the stream twice:
  a complete verification pass (streaming gunzip / tar member check, read to
  the end), then the load/extract pass; nothing touches the target before the
  first pass succeeded. SQLite restores use one pass into the temp file next
  to the target, renamed only when the decompressed size equals the manifest's
  raw size. Downloads stream with backpressure (`Content-Length` only when
  exact, i.e. unencrypted; encrypted manifests are re-encrypted on the fly to
  `<archive>.age`), and an error after the first byte breaks the response.
  A deduplicated parent copied into a deduplicated destination streams once
  into the copy's landing (whose manifest is written only after the verified
  stream ended); the copy's chunker, manifest name and content hash are the
  same as with staging. Path restores stage the archive *and* its extracted
  tree, so `auto` stages them only when the temp dir has room for both
  (stored archive + raw tar size). In stream mode the first pass is a full
  safety check (the staged extraction runs the same one: types, absolute
  paths, `..`, paths through symlinks, link targets, plus a required
  end-of-archive marker; no limit on the number of members) that also detects the layout (one root folder, one
  file, or a flat tree); the second pass re-emits a clean tar (root folder
  stripped, raw name bytes kept, symlinks escaping the tree dropped like
  `rsync --safe-links` and listed in the restore log, first 20) into `tar -xf -` on this host,
  gzip over SSH into `tar -xzf -` on a server, or one S3 object per regular
  file (directories and symlinks are not objects, hard links are re-read from
  their target's object, large files go up as bounded multipart uploads). A
  target that does not exist yet is extracted into a sibling
  `.<name>.lazybackup-restore-XXXXXX` dir and renamed only after tar exited 0
  **and** the pass ended with the archive's end marker; any failure removes
  the temp dir. An existing folder is merged in place (files not in the
  backup are kept); a failure there leaves it partially restored and the
  error says so. A single-file backup goes through a temp file next to the
  target path. Folders are written with owner access and get their archived
  mode at the end, so a user other than root can restore read-only folders.
  Hard links stay hard links (the staged rsync copy stores them
  as separate files). Git mirror restores in stream mode run the strict check
  over one pass, then `tar -xzf -` from a second pass; restores onto a server
  (both modes) stream the archive over SSH stdin into `tar -xzf -`, with no
  archive written to the server's `/tmp`. The mirror is extracted into a hidden
  folder inside the destination and swapped in when complete, so an existing
  mirror is replaced whole, or left unchanged on a failure. A Bro Space restore still needs its
  whole packs in a local temp store; only the rebuilt archive is no longer
  staged.
- **Index cache (S3/SSH):** landing, chunk GC/repack and restore planning
  need every pack index of the destination. For S3 and SSH destinations
  LazyBackup keeps a byte-for-byte copy of each index (ciphertext stays
  ciphertext for `.idx.age`) in
  `<instance data dir>/cache/dedup-index/<configId>/<sha256(destination)>/`
  (`DEDUP_INDEX_CACHE_DIR` overrides the root, `DEDUP_INDEX_CACHE=off`
  disables it). The destination identity is `s3` + endpoint + region +
  bucket + base prefix, or `ssh` + server id + host + port + base path. A
  cached file is named `<index>~<size>~<token>` (token = hash of the listed
  S3 ETag and modification time) and is used only when it matches the live
  listing, so a run still lists `index/` but downloads only new or changed
  indexes. Indexes this instance uploads are written through to the cache and
  adopted on the next listing; deleted indexes are deleted through; entries
  missing from a complete listing are pruned (never after a listing error).
  A cached index that fails to decrypt, parse or match its pack size is
  dropped and re-read from the destination once, so a damaged cache can
  never break a backup or restore. Pack listings are never cached, so a
  cached index can never make a chunk look present when its pack is gone.
  Chunk GC also needs the chunk ids of every retained manifest. For each
  manifest it keeps a small binary entry in `manifests/` under the same
  directory, named `<sha256(relPath)[:40]>~<size>~<token>` (token = hash of
  the listed S3 ETag and modification time, plus the inode on SSH, which a
  rewrite through temp + `mv` changes). The entry holds a header (magic,
  manifest size and sha256, whether the manifest's `store` resolves to this
  store, id count, rel path), the raw 32-byte chunk ids and a sha256 of
  everything before it. It is built only from a manifest that parsed exactly
  as GC requires, used only when it matches the live manifest listing and
  its checksum, and otherwise dropped, re-read from the destination and
  rewritten atomically; entries for manifests that left a complete listing
  are pruned. So after the first pass GC downloads only manifests that are
  new or changed since the last run (usually one per run) and parses no JSON
  for the others. SSH hosts without `stat -c` list manifests without a size
  and are never cached. Restore planning reads one manifest and needs all of
  it, so it keeps reading the manifest itself.
  Each run logs `Index cache: N indexes (C cached, D downloaded, P pruned)`
  (GC: `Chunk GC index cache: … ; manifests read: D downloaded (size), C from
  cache (size not downloaded)`; restores in the `Deduplicated restore: …`
  lines). The cache costs about 0.1% of the stored data, plus 32 bytes per
  chunk of each retained manifest (about 0.025% of each retained archive);
  deleting a backup removes its directory and the maintenance janitor
  removes caches of deleted backups and destinations unused for 30 days.
  Local destinations are already local and Bro Space keeps its own catalog,
  so neither uses this cache. Manifest bytes themselves are never cached;
  only GC's chunk-id entries are, revalidated against every listing because
  non-versioned destinations rewrite manifests in place.
- **Memory:** landing, restore planning and chunk GC keep chunk ids as
  32-byte binary keys in compact tables, not as JS strings. Approximate
  steady memory per chunk: **landing** ~55 bytes per chunk id known to the
  run (every chunk in the destination's indexes of the run's mode, plus the
  archive's new chunks) + 4 bytes per chunk of the archive; **restore/download
  plan** ~55 bytes per unique manifest chunk + 4 bytes per manifest position
  (+ a few bytes per merged pack range), kept for the whole (reopenable)
  plan; **GC** ~55 bytes per live chunk id (all manifests together) plus one
  small record per index. So a destination with 8M chunks needs roughly
  0.5 GB for landing or GC instead of several GB. What still dominates is
  transient: parsing one manifest's JSON costs roughly 250 bytes per chunk
  while it is parsed (a 4M-chunk manifest is ~290 MB of JSON), and up to 8
  indexes are parsed at a time; the parsed strings are dropped right after
  their ids are folded into a table, and LazyBackup asks Bun for a full
  collection every ~32 MiB of parsed JSON so that garbage does not pile up.
  Repack holds at most its read budget (`repackMaxReadBytes`) of staged pack
  entries.
- **Single writer:** only one LazyBackup instance may own a destination base
  (the same rule as every other backup). Two instances sharing a base can
  delete each other's packs during GC.
- **Integrity at rest:** a blob corrupted or swapped at the destination is
  detected when a restore reads that chunk, not when a later backup reuses its
  id. Run **Verify** (quick or deep) from the backup page, MCP
  `verify_backup`, `POST /api/backups/:id/verify`, or on the schedule in
  Settings → Data & maintenance (quick weekly by default, deep opt-in) to check
  the whole store before a restore needs it; deep verification reads every pack
  once and checks its SHA-256 and every chunk blob. Verify marks affected runs
  **Damaged** in History; **Repair** salvages healthy chunks and lets the next
  backup re-upload what was lost. Schedule periodic test restores too (Status
  warns when the last successful restore is older than 90 days).

## Verifying a store

**Verify** is an integrity check of a deduplicated destination. It runs as a
background job: start it from the **Verify** button on the backup page, the
MCP tool `verify_backup` (waits by default; `wait: false` returns
`{ verifyId, status: "running" }`), or `POST /api/backups/:id/verify` (body
`{ readData?: boolean, wait?: boolean }`; returns `202 { verifyId, status:
"running" }`, or the finished row with `wait: true`). Jobs are recorded in
`verify_runs`; follow one with `GET /api/verifications/:id` (live log and
progress while running) and stop it with `POST /api/verifications/:id/cancel`.
Verification is read-only to the destination; the local index/manifest caches
may self-heal as usual.

- **Quick check** (default): lists manifests, packs and indexes; verifies every
  manifest parses, its `store` field matches its location, its sealed metadata
  decrypts when encrypted, and its SHA-256 matches the run history
  (`artifactSha256`) when a live dedup run exists under the current destination
  base; reports history manifests missing from the destination;
  decrypts/parses every index (including `.idx.age`), checks its `packSize`
  against the listed pack, and confirms every chunk referenced by any manifest
  resolves to an existing pack. It reads metadata and indexes only, plus the
  packs a previous finished check already found damaged, so known damage stays
  visible until it is repaired. It cannot see a byte changed in place inside a
  pack of the same size; a deep check can.
- **Deep check** (`readData=true`): everything above, plus reads every pack
  once and checks `sha256(pack bytes) == packId`; then decodes every chunk blob
  its indexes describe: unencrypted blobs must decompress and match their
  plaintext SHA-256 chunk id; encrypted blobs must pass age AEAD and decompress
  to a valid gzip member. It catches bit rot, truncation, swapped blobs,
  tampered plain indexes and tampered manifests before a restore is attempted.
  It does not recompute each manifest's `contentSha256` (restores do) and does
  not rebuild lost data.
- **Report:** `ok` is false when any error is found; issues carry `severity`
  (`error` / `warning`), a `code`, a message and a few examples. Missing or
  corrupt live data, unreadable/invalid manifests or indexes, manifest hash
  mismatches and missing history manifests are errors. Orphan packs (no index),
  indexes whose pack is missing, and packs not referenced by any manifest are
  warnings (GC cleans them after the grace period). `result.damage` lists the
  damaged packs and indexes (each confirmed by a second read where applicable)
  and the affected manifests with their missing/damaged chunk counts. Runs
  whose manifest cannot be restored as the store stands are marked **Damaged**
  in History (`backup_history.artifact_damage`).
- **Encrypted stores** need age identities from the vault to decrypt indexes
  and chunk blobs; a missing identity is reported as `identities-missing`.
- **Scheduling:** Settings → Data & maintenance → Deduplicated storage checks
  has `dedupVerifyIntervalDays` (quick, default 7, 0 = off) and
  `dedupDeepVerifyIntervalDays` (deep, default 0 = off, max 365). The first
  tick runs 15 minutes after startup, then hourly; at most 2 checks/repairs run
  at once, and extra due backups wait for the next tick. A config must have a
  successful run; a deep check satisfies the quick schedule. A failed attempt
  waits 24 hours before the next scheduled one. Manual checks return 409 while a
  backup of that config is running or another verify/repair job of it is
  active; a scheduled check that overlaps a backup waits and redoes its
  metadata pass. A clean read or a repair clears damaged markers; after a
  successful backup, if any run of that config is still marked damaged, a
  quick check starts automatically (`after-run`) to clear the runs the new
  backup healed.
- **Bro Space peers:** metadata comes from the sender catalog and live history
  manifests; the friend's app inspects its own disk (exists, size, and SHA-256
  for deep checks or packs already known damaged), so a deep check transfers
  no backup data. A mailbox check moves the run to `waiting` until the friend
  syncs; the row survives restarts and expires after 7 days (failed, no
  webhook). A direct peer answers during the request. The friend's app must
  support object checks (it announces `object-check` in its ping); an older
  app gets a clear error asking to update. Files still waiting for delivery
  are skipped with a `peer-not-delivered` warning. The hash is computed by the
  friend's program: this detects disk failures and lost objects, not a friend
  or app that lies; only a restore proves the data.
- **Access and notifications:** `read_only` API tokens may start quick checks
  and read verification runs; deep checks (`readData=true`) and Repair are 403
  for `read_only`. The failure webhook sends `backup.verify_failed` when a
  check (or a repair's follow-up check) finishes with problems and the damage
  differs from the previous finished check; repeating the same damage does not
  re-alert. A scheduled check that keeps failing to complete alerts once after
  no completed check of that kind landed for 3× its interval. Status shows a
  check for problem backups and for old unchecked deduplicated backups when
  scheduling is off; Prometheus exports `lazybackup_dedup_verify_problems` and
  `lazybackup_last_verify_success_timestamp_seconds`. The maintenance janitor
  keeps the newest 20 finished verify/repair rows per backup plus its latest
  verify and latest deep verify (running/waiting rows are never pruned).

The run history is the manifest trust anchor: each successful dedup run stores
the manifest's SHA-256 in `artifactSha256`, and restores/downloads check it too.
Runs whose artifact lives outside the current destination base are counted as
`ignoredHistoryRuns` and not checked. If the destination has never used dedup
(`enableDedup` off and no dedup history), Verify returns `supported: false`
with a reason.

Uploads to the chunk store are verified before the manifest is written: local
packs/indexes/manifests are fsynced (and their directory synced) before
rename; S3 sends `ChecksumSHA256` and HEAD-checks the uploaded object's size
(write-only credentials that cannot HEAD are tolerated); SSH checks the
uploaded temp file's byte size and, when the remote host has `sha256sum` or
`shasum -a 256`, its SHA-256 before the atomic rename (hosts with neither tool
still get the size check).

### Repairing a store

**Repair** tries to make a damaged store consistent again. It only runs after
a finished verification found repairable damage (damaged packs or indexes, or
a peer manifest missing/corrupt): `POST /api/backups/:id/repair` body
`{ confirm: true }` returns `202 { verifyId }` (ask `GET
/api/verifications/:id` for the repair run), the MCP tool `repair_backup`
(requires `confirm: true`, waits by default) does the same, and the backup
page's Verify dialog offers **Repair** when damage is repairable. Without
`confirm: true` the API answers 400; no finished check, no repairable damage,
another verify/repair, or a running backup, restore or linked copy of that
backup answers 409 with a readable reason. Repair is exclusive and audited
(`repair_backup`).

- **Local, SSH and S3:** repair re-checks every candidate pack (a pack that
  turns out healthy is left untouched) and re-reads an unreadable index twice
  before declaring it damaged. It copies every healthy chunk of a damaged pack
  that has no other healthy copy into new packs. All new packs and then their
  indexes are uploaded before any damaged index is deleted. Damaged packs are
  never deleted by repair: they stay without an index and GC sweeps them after
  the grace period. Missing age identities or recipients leave encrypted
  candidates untouched and reported as skipped.
- **No invented data:** chunks whose only copies are corrupt are counted as
  lost. Old runs that need them stay marked **Damaged** as long as the loss
  remains; the next backup re-uploads those chunks if the source still has
  them (content-addressed chunks heal old runs), and a clean quick check or
  repair clears the markers. If the source no longer has the data, the old run
  cannot be restored.
- **Bro Space:** repair does not salvage pack bytes from the friend. It
  re-uploads missing/damaged indexes and manifests from a good sender-catalog
  copy; for a damaged pack it drops the catalog index and deletes/tombstones
  the pack and its indexes on the friend (an open recall skips the object); for
  a pack missing on the friend it only drops the local catalog index and
  deletes nothing there (the disk may simply not be mounted), so old runs can
  still be restored if the files come back. The next backup uploads the lost
  chunks again. A bad/missing local catalog copy or a missing live history row
  is reported as skipped.
- **After repair:** the same job runs a quick verification and stores both
  results (`{ repair, verify }`); the run ends `ok` only when nothing remains,
  otherwise `problems`. The GC/repack verifies every chunk it copies and aborts
  the repack on a corrupt chunk, so a damaged blob can never be laundered into
  a new pack.

## Recovering a backup without LazyBackup

A deduplicated backup is a manifest JSON plus pack files and their indexes, so
it can be reassembled with standard tools (`bash` 4+, `jq`, `tail`/`head`,
`gzip`, and `age` when encrypted). **Use bash 4 or newer** for the scripts below:
they use associative arrays, and macOS ships bash 3.2 (install a newer bash with
Homebrew or run the script in Linux/Docker). Download the manifest
`web.sql.gz.chunks.json`, the `.lazybackup-chunks/index/` files and the
referenced `.lazybackup-chunks/packs/` files (keeping the directory layout), or
work on the destination. The manifest's sorted `packs` array names the pack ids
that held its chunks when it was written (a useful checklist when copying
objects off a Bro Space friend; stale after repack, the indexes stay
authoritative). `store` tells you where the chunk directory is relative to the
manifest's folder (`.lazybackup-chunks`, or `../.lazybackup-chunks` for a
versioned manifest).

Each blob is a complete gzip member (when encrypted, a complete age file whose
plaintext is one gzip member). The recipes build an `id → pack offset length`
table from every pack index, walk the manifest's `.chunks[]` in order, slice
each blob with `tail -c +$((off+1))` and `head -c <len>` (piping encrypted blobs
through `age -d -i key.txt`), and append to `restored.gz`. Concatenating blobs
in manifest order yields a valid multi-member gzip stream that decompresses to
the original archive; `gzip -t` verifies it, then use `tar xzf` for tarballs or
`gunzip`/`psql` for dumps. The recipes avoid starting a process per lookup by
joining the indexes once into a bash associative array.

### Unencrypted

Run from the folder containing the manifest. Requires `bash`, `jq`, `gzip`,
`sha256sum` and `cut`. The verification step computes `contentSha256` the way
the manifest's chunker defines it: the whole decompressed stream for
`fastcdc-gear32-v1`, or — for `tar-member-fastcdc-v1` — each chunk's
decompressed plaintext hashed with `sha256sum`, converted from hex to its 32
raw bytes, concatenated in manifest order, and hashed again.

<!-- recovery-plain:start -->
```bash
set -eu
manifest="web.sql.gz.chunks.json"
store="$(dirname "$manifest")/$(jq -r '.store' "$manifest")"
declare -A where=()
for idx in "$store"/index/*.idx; do
  pack="$(basename "$idx" .idx)"
  while IFS=$'\t' read -r id off len; do
    where["$id"]="$pack $off $len"
  done < <(jq -r '.chunks[] | @tsv' "$idx")
done
: > restored.gz
while IFS= read -r id; do
  info="${where[$id]:?missing chunk $id}"
  read -r pack off len <<< "$info"
  tail -c +$((off + 1)) "$store/packs/$pack.pack" | head -c "$len" >> restored.gz
done < <(jq -r '.chunks[]' "$manifest")
gzip -t restored.gz
algorithm="$(jq -r '.chunker.algorithm' "$manifest")"
expected="$(jq -r '.contentSha256' "$manifest")"
if [ "$algorithm" = "fastcdc-gear32-v1" ]; then
  actual="$(gzip -dc restored.gz | sha256sum | cut -d' ' -f1)"
else
  digests="$(mktemp)"
  trap 'rm -f "$digests"' EXIT
  while IFS= read -r id; do
    info="${where[$id]:?missing chunk $id}"
    read -r pack off len <<< "$info"
    hex="$(tail -c +$((off + 1)) "$store/packs/$pack.pack" | head -c "$len" | gzip -dc | sha256sum | cut -d' ' -f1)"
    out=""
    while [ -n "$hex" ]; do
      out="${out}\\x${hex:0:2}"
      hex="${hex:2}"
    done
    printf '%b' "$out" >> "$digests"
  done < <(jq -r '.chunks[]' "$manifest")
  actual="$(sha256sum "$digests" | cut -d' ' -f1)"
fi
[ "$actual" = "$expected" ] || { echo "contentSha256 mismatch: expected $expected, got $actual" >&2; exit 1; }
# tar xzf restored.gz          (for tarballs)
# gunzip -c restored.gz > web.sql   (for dumps)
```
<!-- recovery-plain:end -->

### Encrypted

Encrypted stores have `.idx.age` indexes and age-encrypted blobs; export an age
identity from Settings → Encryption to `key.txt`. The age identity is also
inside an instance archive: after extracting it, get one with
`jq -r '.keys[].identity' age-vault.json` (it prints every identity in the
vault, one per line; save the right one to `key.txt`). Requires `bash` 4+,
`jq`, `age`, `gzip`, `base64`, `sha256sum` and `cut`. Run from the folder
containing the manifest. The expected digest comes from decrypting the `sealed`
metadata; the per-chunk digest verification for `tar-member-fastcdc-v1` is the
same as above but decrypts each blob with `age -d -i "$key"` before
decompressing it.

<!-- recovery-encrypted:start -->
```bash
set -eu
manifest="web.sql.gz.chunks.json"
key="key.txt"
store="$(dirname "$manifest")/$(jq -r '.store' "$manifest")"
declare -A where=()
for idx in "$store"/index/*.idx.age; do
  [ -e "$idx" ] || continue
  pack="$(basename "$idx" .idx.age)"
  while IFS=$'\t' read -r id off len; do
    where["$id"]="$pack $off $len"
  done < <(age -d -i "$key" "$idx" | jq -r '.chunks[] | @tsv')
done
: > restored.gz
while IFS= read -r id; do
  info="${where[$id]:?missing chunk $id}"
  read -r pack off len <<< "$info"
  tail -c +$((off + 1)) "$store/packs/$pack.pack" | head -c "$len" | age -d -i "$key" >> restored.gz
done < <(jq -r '.chunks[]' "$manifest")
gzip -t restored.gz
sealed="$(jq -r '.sealed' "$manifest" | base64 -d | age -d -i "$key")"
algorithm="$(jq -r '.chunker.algorithm' "$manifest")"
expected="$(printf '%s' "$sealed" | jq -r '.contentSha256')"
if [ "$algorithm" = "fastcdc-gear32-v1" ]; then
  actual="$(gzip -dc restored.gz | sha256sum | cut -d' ' -f1)"
else
  digests="$(mktemp)"
  trap 'rm -f "$digests"' EXIT
  while IFS= read -r id; do
    info="${where[$id]:?missing chunk $id}"
    read -r pack off len <<< "$info"
    hex="$(tail -c +$((off + 1)) "$store/packs/$pack.pack" | head -c "$len" | age -d -i "$key" | gzip -dc | sha256sum | cut -d' ' -f1)"
    out=""
    while [ -n "$hex" ]; do
      out="${out}\\x${hex:0:2}"
      hex="${hex:2}"
    done
    printf '%b' "$out" >> "$digests"
  done < <(jq -r '.chunks[]' "$manifest")
  actual="$(sha256sum "$digests" | cut -d' ' -f1)"
fi
[ "$actual" = "$expected" ] || { echo "contentSha256 mismatch: expected $expected, got $actual" >&2; exit 1; }
# tar xzf restored.gz          (for tarballs)
# gunzip -c restored.gz > web.sql   (for dumps)
```
<!-- recovery-encrypted:end -->

The download button in History performs the same reassembly and wraps the
result as `<archive>.age` for encrypted backups; these recipes give you the plain
archive directly.

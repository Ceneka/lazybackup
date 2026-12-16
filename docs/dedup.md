# Deduplicated storage

Opt-in per backup with **Deduplicate storage** (API field `enableDedup`). Instead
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
versioning, history) works unchanged.

## Scope

- **Destinations:** this host (local), SSH servers and S3. **Not** Bro Space
  peers and **not** LazyBackup instance backups.
- **Sources:** Docker volumes, database dumps, Git mirrors and path backups. A
  path backup with dedup is packed as a single `.tar.gz` archive before
  chunking, so it is no longer a browsable/rsync mirror at the destination
  (`deleteExtraneous`, `--link-dest` and the unchanged-upload skip do not apply).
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
  blob). With dedup, a server or S3 `destinationPath` must be normalized: no
  empty, `.` or `..` segments (a leading `/` or `~/` and trailing slashes are
  fine). Restore derives the store base from the manifest path, so other paths
  are rejected at save/run time.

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
- Each chunk is the gzip-compressed content-defined piece of the raw archive
  stream (FastCDC `fastcdc-gear32-v1`, 64 KiB min / 128 KiB average / 512 KiB
  max). Unencrypted chunk ids are the SHA-256 of the raw chunk bytes;
  encrypted chunk ids are HMAC-SHA256 with a per-config key derived from the
  active age identity, so names and ids reveal nothing to the storage provider.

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
  "chunks": ["ab12cd…", "ef34ab…"],
  "rawSize": 123456789,
  "contentSha256": "9f86d0…"
}
```

- `archive` — original archive file name; `encoding` is always `gzip-members`.
- `store` — chunk directory relative to the manifest's folder:
  `.lazybackup-chunks` for a manifest at the base, `../.lazybackup-chunks` for a
  manifest inside a version folder.
- `chunks` — ordered chunk ids; concatenating them in this order reconstructs
  the archive. Chunk ids are resolved to pack ranges through the store's pack
  indexes.
- Unencrypted manifests include `rawSize` (bytes of the raw archive stream
  before chunk-level gzip) and `contentSha256` (SHA-256 of the raw stream,
  verified on restore).
- Encrypted manifests (`"encryption": "age"`) omit `rawSize` and
  `contentSha256` and carry `sealed` instead: base64 of an age-encrypted JSON
  payload `{ "contentSha256": …, "rawSize": … }` addressed to the vault
  recipients. Chunk ids stay in the clear (as keyed HMACs) so GC can find the
  indexes and check live references, while the pack indexes are encrypted with
  the same recipients.

The v2 format, pack/index layout, `fastcdc-gear32-v1` parameters and the chunk
id derivation are permanent: changing the chunker or manifest schema requires a
new algorithm id or manifest version, not an edit to existing data. Never
modify files inside `.lazybackup-chunks/` by hand.

## Retention and garbage collection

Version and file retention work on manifests like any other archive (they are
listed/deleted as files in version folders). After retention, each run runs a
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

Because the store lives at the destination base, deleting the whole destination
path (or changing it) leaves old packs behind; remove
`<base>/.lazybackup-chunks` manually only after all manifests under that base
are gone.

## Operational notes

- **Single writer:** only one LazyBackup instance may own a destination base
  (the same rule as every other backup). Two instances sharing a base can
  delete each other's packs during GC.
- **Integrity at rest:** a blob corrupted or swapped at the destination is
  detected when a restore reads that chunk, not when a later backup reuses its
  id. Schedule periodic test restores (Status warns when the last successful
  restore is older than 90 days).

## Recovering a backup without LazyBackup

A deduplicated backup is a manifest JSON plus pack files and their indexes, so
it can be reassembled with standard tools. Download the manifest
`web.sql.gz.chunks.json`, the `.lazybackup-chunks/index/` JSON files and the
referenced `.lazybackup-chunks/packs/` files (keeping the directory layout), or
work on the destination. `store` tells you where the chunk directory is
relative to the manifest's folder (`.lazybackup-chunks`, or
`../.lazybackup-chunks` for a versioned manifest).

### Unencrypted

```bash
# Run from the folder containing web.sql.gz.chunks.json
dir="$(dirname web.sql.gz.chunks.json)/$(jq -r '.store' web.sql.gz.chunks.json)"
jq -r '.chunks[]' web.sql.gz.chunks.json | while read -r id; do
  for idx in "$dir"/index/*.idx; do
    entry="$(jq -r --arg id "$id" '.chunks[] | select(.[0] == $id) | "\(.[1]) \(.length)"' "$idx")"
    if [ -n "$entry" ]; then
      off="${entry% *}"
      len="${entry#* }"
      pack="$(jq -r '.pack' "$idx")"
      tail -c +$((off + 1)) "$dir/packs/$pack.pack" | head -c "$len"
      break
    fi
  done
done > web.sql.gz
gzip -t web.sql.gz   # optional integrity check
```

Each blob is a complete gzip member, so concatenating them yields a valid gzip
stream that decompresses to the original archive (`tar xzf` for tarballs,
`gunzip`/`psql` for dumps). On S3 or an SSH destination, download the manifest,
indexes and packs (keeping the `packs/` and `index/` layout) or read them there.

### Encrypted

Pack indexes and blobs are age-encrypted to the vault recipients. First decrypt
every `.idx.age` index to a temporary plain-index directory (they are strict
JSON), then decrypt each extracted blob with any vault identity (`age` CLI, key
exported from Settings → Encryption):

```bash
dir="$(dirname web.sql.gz.chunks.json)/$(jq -r '.store' web.sql.gz.chunks.json)"
mkdir -p plain-index work
for f in "$dir"/index/*.idx.age; do
  [ -e "$f" ] || continue
  age -d -i key.txt "$f" > "plain-index/$(basename "$f" .age)"
done
jq -r '.chunks[]' web.sql.gz.chunks.json | while read -r id; do
  for idx in plain-index/*.idx; do
    entry="$(jq -r --arg id "$id" '.chunks[] | select(.[0] == $id) | "\(.[1]) \(.length)"' "$idx")"
    if [ -n "$entry" ]; then
      off="${entry% *}"
      len="${entry#* }"
      pack="$(jq -r '.pack' "$idx")"
      tail -c +$((off + 1)) "$dir/packs/$pack.pack" | head -c "$len" > work/chunk.age
      age -d -i key.txt work/chunk.age >> web.sql.gz
      break
    fi
  done
done
rm -rf plain-index work
```

The download button in History performs the same reassembly and wraps the
result as `<archive>.age` for encrypted backups; this recipe gives you the plain
archive directly.

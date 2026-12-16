# Deduplicated storage

Opt-in per backup with **Deduplicate storage** (API field `enableDedup`). Instead
of writing a fresh copy of the archive on every run, LazyBackup splits the
packed archive into content-defined chunks and stores each chunk once under
`<destination>/.lazybackup-chunks/`. A run writes only the chunks that are not
already at the destination plus a small `<archive>.chunks.json` manifest, which
becomes the run's artifact. Repeated trees, volume tarballs and database dumps
with small row changes shrink a lot; workloads with scattered random changes in
previously untouched blocks see little or no gain (the chunk store behaves like
a normal archive there).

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
- **Encryption:** compatible. Each chunk is age-encrypted with the active vault
  key and recovery recipients (`.gz.age`). Restore decrypts transparently; a
  download of an encrypted deduplicated backup returns an `<archive>.age` file,
  like any other encrypted backup.
- **Linked copies:** a copy has its own `enableDedup` destination setting and
  can deduplicate its copy independently.
- **Server → server:** deduplicated runs always relay through this host.
- **Key rotation:** with encryption, chunk ids are derived from the active age
  identity and the backup config id. Rotating the active vault key produces new
  ids, so deduplication restarts once (old chunks become unreferenced and are
  collected by GC); older backups stay restorable as long as their key remains
  in the vault (retired/compromised keys are kept).

## Layout

`<base>` is the backup's destination path (or S3 prefix). Chunks always live at
the base; the manifest sits where the archive would have landed:

```
<base>/.lazybackup-chunks/ab/<id>.gz          # unencrypted chunk
<base>/.lazybackup-chunks/ab/<id>.gz.age      # encrypted chunk
<base>/<archive>.chunks.json                  # manifest (versioning off)
<base>/<version>/<archive>.chunks.json        # manifest (versioning on)
```

`ab` is the first two hex characters of the 64-character chunk id (sharded to
keep directories small). Each chunk is the gzip-compressed content-defined piece
of the raw archive stream (FastCDC `fastcdc-gear32-v1`, 64 KiB min / 128 KiB
average / 512 KiB max). Unencrypted chunk ids are the SHA-256 of the raw chunk
bytes; encrypted chunk ids are HMAC-SHA256 with a per-config key derived from
the active age identity, so object names reveal nothing to the storage provider.

## Manifest format (v1)

The manifest is strict JSON. Unknown fields, other versions or unsafe paths are
rejected and make the backup non-restorable.

```json
{
  "format": "lazybackup-chunks",
  "version": 1,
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
  the archive.
- Unencrypted manifests include `rawSize` (bytes of the raw archive stream
  before chunk-level gzip) and `contentSha256` (SHA-256 of the raw stream,
  verified on restore).
- Encrypted manifests (`"encryption": "age"`) omit `rawSize` and
  `contentSha256` and carry `sealed` instead: base64 of an age-encrypted JSON
  payload `{ "contentSha256": …, "rawSize": … }` addressed to the vault
  recipients. Chunk ids stay in the clear (as keyed HMACs) so GC can run
  without private keys. Each chunk file is `.gz.age` (gzip-compressed, then
  age-encrypted).

The v1 format and `fastcdc-gear32-v1` parameters are permanent: changing the
chunker or manifest schema requires a new algorithm id or manifest version, not
an edit to existing data. Never modify files inside `.lazybackup-chunks/` by
hand.

## Retention and garbage collection

Version and file retention work on manifests like any other archive (they are
listed/deleted as files in version folders). After retention, each run runs a
best-effort, conservative chunk GC on the destination (also when dedup was
switched off later but the destination still has a chunk store):

- It reads every manifest at the base and in version folders (`depth 1–2`).
  If **any** manifest cannot be read or parsed, GC skips the whole destination
  and deletes nothing (an unreadable manifest may reference chunks).
- Chunks referenced by a valid manifest are kept. Unreferenced chunks younger
  than **1 hour** are also kept so an in-flight landing whose manifest is not
  written yet is not raided.
- Everything else is deleted and logged as
  `Chunk GC: removed N unreferenced chunks (size)`. GC errors are warnings, not
  run failures.

Because the store lives at the destination base, deleting the whole destination
path (or changing it) leaves old chunks behind; remove `<base>/.lazybackup-chunks`
manually only after all manifests under that base are gone.

## Recovering a backup without LazyBackup

A deduplicated backup is just a manifest JSON plus content-addressed chunk
files, so it can be reassembled with standard tools. Given the manifest
`web.sql.gz.chunks.json` (downloaded next to its chunks, or on the destination),
`store` tells you where the chunk directory is relative to the manifest's folder
(`.lazybackup-chunks`, or `../.lazybackup-chunks` for a versioned manifest).

### Unencrypted

```bash
# from the folder containing web.sql.gz.chunks.json
dir="$(dirname web.sql.gz.chunks.json)/$(jq -r '.store' web.sql.gz.chunks.json)"
jq -r '.chunks[]' web.sql.gz.chunks.json | while read -r id; do
  cat "$dir/${id:0:2}/$id.gz"
done > web.sql.gz
gzip -t web.sql.gz   # optional integrity check
```

Each chunk is a complete gzip member, so concatenating them yields a valid gzip
stream that decompresses to the original archive (`tar xzf` for tarballs,
`gunzip`/`psql` for dumps). On S3 or an SSH destination, download the manifest
and the chunk objects (keeping the `ab/<id>.gz` layout) or read them there.

### Encrypted

Chunks are `.gz.age` files. Decrypt each chunk with any vault identity
(`age` CLI, key exported from Settings → Encryption) and concatenate the
decrypted gzip members:

```bash
dir="$(dirname web.sql.gz.chunks.json)/$(jq -r '.store' web.sql.gz.chunks.json)"
jq -r '.chunks[]' web.sql.gz.chunks.json | while read -r id; do
  age -d -i key.txt "$dir/${id:0:2}/$id.gz.age"
done > web.sql.gz
```

The download button in History performs the same reassembly and wraps the
result as `<archive>.age` for encrypted backups; this recipe gives you the plain
archive directly.

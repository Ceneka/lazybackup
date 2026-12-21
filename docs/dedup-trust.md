# Deduplicated storage: trust model and comparison

This page explains what LazyBackup's deduplicated storage guarantees, how it
compares with established deduplicating backup tools, and which limitations
remain. For the on-disk format and recovery recipes see
[Deduplicated storage](./dedup.md).

## Summary

LazyBackup splits packed archives into content-defined chunks
(`fastcdc-gear32-v1`, 64 KiB min / 128 KiB average / 512 KiB max; incremental
folder, S3 and Git sources use `tar-member-fastcdc-v1` so unchanged files keep
their chunks), stores each chunk once in ~16 MiB packs with one strict JSON
index per pack, and writes a small strict JSON manifest per run. Encryption
(optional, forced on Bro Space) is `age` per chunk blob and per index, with
keyed HMAC chunk ids derived from the active age identity, the backup config id
and the recipient set.

The design is deliberately conservative and fail-closed: strict parsers with
hard caps, pack → index → manifest write order, a manifest written only after
the archive self-test and every upload succeeded, restore planning that
resolves every chunk before emitting a byte, the last chunk held back until
`rawSize` and `contentSha256` match, and a GC that skips the whole destination
whenever any manifest, index, size or live chunk location is not fully
understood.

The biggest gap compared with mature tools was proactive verification: until
now corruption at rest was only detected when a restore read the affected
chunk. LazyBackup now has a read-only **Verify** check (UI, MCP `verify_backup`
and `GET /api/backups/:id/verify`), including a deep mode that reads every pack
once and verifies pack hashes and chunk blobs. See
[Verifying a store](./dedup.md#verifying-a-store).

## How it compares

| Dimension | LazyBackup | restic | BorgBackup | Kopia | Duplicacy | Duplicati |
|---|---|---|---|---|---|---|
| **Chunking** | FastCDC gear32, 64/128/512 KiB; `tar-member` variant cuts at each tar member | Rabin CDC, 512 KiB–8 MiB, ~1 MiB average | buzhash ~2 MiB (512 KiB–8 MiB); Borg 2 adds more chunkers | CDC (buzhash default ~4 MiB) or fixed splitters | CDC pack-and-split, 4 MiB average (1–16 MiB) | Fixed 100 KiB blocks (no CDC) |
| **Chunk ids / keys** | Plain SHA-256 of raw chunk, or HMAC-SHA256 keyed from the active age identity + config id + recipients | SHA-256 of plaintext inside encrypted indexes/headers; file names are hash of ciphertext | Keyed MAC of plaintext used as object id | Content id from cryptographic hash; HMAC secret in repository format | HMAC id from random per-repo keys | SHA-256 in local DB; remote names/key per volume |
| **Layout / index** | Packs (~16 MiB) + strict separate JSON index (`index/<packId>.idx[.age]`); manifest v2 per archive; no per-file tree | Packs (~16 MiB) with authenticated header at the end; encrypted JSON index; snapshots/trees | Append-only segment log (~500 MiB) with transactions, index/hints/integrity files; rebuildable | Blobs in packs with recoverable index at end of pack; index blobs; LAMS manifests | One file per chunk named by id; encrypted snapshot JSON per revision | `.dblock` zip volumes (≤50 MiB) with internal manifest; `.dindex`; `.dlist`; local SQLite index |
| **Encryption / compression** | age (X25519 + ChaCha20-Poly1305) per blob and index; `sealed` age metadata; gzip level 6 fixed | AES-256-CTR + Poly1305-AES; repo v2 supports zstd levels | AES-256-CTR + HMAC/BLAKE2; Borg 2 AEAD modes; lz4/zstd/zlib/lzma/obfuscate | scrypt + AES-256-GCM envelope; AES-GCM/ChaCha20-Poly1305 chunks; optional zstd/s2 | AES-GCM per chunk/snapshot; LZ4 (optional zstd) | AES Crypt per volume; zip before encryption |
| **Verification** | `Verify` quick (manifests, indexes, pack sizes, chunk resolution, manifest hashes vs history) and deep (`readData`: reads every pack, verifies pack SHA-256 and every chunk blob) | `check`; `check --read-data` / subsets; `repair index/snapshots/packs` | `borg check`; `--verify-data`; `--repair` | `snapshot verify`; `content verify`; sampled or full data; limited repair | `check`, `-files`, `-chunks`, fossils/resurrect/rewrite | sampled post-backup `test`; `--full-block-verification`; `repair`; RecoveryTool |
| **Locking / append-only** | Single-writer per destination documented, not enforced by a destination lock; no append-only/WORM/soft-delete yet | Repository locks with expiry; append-only via backend/object lock | Lock roster/exclusive lock; `--append-only` / `borg serve --append-only` | Owner lock + exclusive maintenance lock; safety delays; Object Lock/restricted keys | Lock-free with two-phase fossil prune; `-exclusive` assumes sole writer | Remote file locking; Object Lock/soft-delete/PITR options |
| **GC / compaction** | Fail-closed mark-sweep; 1 h grace; index before pack; budgeted repack of dead/small packs; new objects before deleting old | `forget` + `prune` mark-sweep, repack, exclusive lock | Transactional compaction with refcounts; blocked by append-only | Full/quick maintenance with owner lock and safety delays | Fossil rename then second-phase prune | Retention + volume compaction; remote lock/soft-delete |

### What LazyBackup shares or does better

- Keyed HMAC chunk ids and per-chunk age AEAD (Borg, Duplicacy and Kopia also
  key or hide ids; plain ids would let a storage provider confirm known
  content).
- True streaming: volume/database archives, path sources, S3 sources and Git
  mirrors stream straight into the chunk store with only ~2 packs of temp
  space; incremental path/S3/Git runs read only new or changed files, and
  `tar-member-fastcdc-v1` keeps unchanged files' chunks without needing a
  parent snapshot tree.
- Strict parsing, hard caps and fail-closed GC, with a full verification pass
  before database/volume/path targets are touched and the last chunk withheld
  until the content hash matches.
- Independent recovery: unencrypted or encrypted backups can be rebuilt with
  `bash`, `jq`, `tail`/`head`, `gzip` and `age` from the documented recipes,
  without LazyBackup (tested against the docs).
- Bro Space delivery tracks every pack/index/manifest object, waits for all
  ACKs, recalls whole packs with SHA-256 checks against the pack id, and keeps
  a sender catalog for disaster recovery.
- Upload checks now cover the deduplicated store too: S3 sends `ChecksumSHA256`
  and HEAD-checks the uploaded object's size (write-only credentials that
  cannot HEAD are tolerated), SSH verifies the uploaded temp file's size and
  SHA-256 when `sha256sum`/`shasum` is available before the atomic rename, and
  local files and their directory are fsynced before rename.

### Where other tools are still ahead

- **Repair:** restic (`repair index/snapshots/packs`), Borg (`check --repair`)
  and Kopia can rebuild indexes or recover intact data from damaged packs.
  LazyBackup's check reports problems but does not repair; losing an index
  currently makes its chunks unlocatable (except from the Bro sender catalog or
  the local index cache while the host survives).
- **Pack self-description:** restic packs carry an authenticated header and
  Kopia can recover an index from the pack itself. LazyBackup indexes are
  separate files; a redundant index or embedded header is future work (the
  destination format is frozen, so it needs a versioned extension).
- **Locking and immutability:** restic/Borg locks, Borg's append-only mode,
  Kopia's maintenance owner/safety delays and Duplicati's Object Lock/soft-delete
  protect against concurrent writers and accidental or malicious deletion.
  LazyBackup still assumes one writer per destination and has no append-only or
  trash mode.
- **Full manifest authentication without history:** encrypted manifests
  authenticate `contentSha256`/`rawSize` and chunk blobs via age, but the
  metadata in clear (archive name, chunk list/order, pack list) is pinned by
  the run history `artifactSha256`, not by a MAC inside the manifest. Without
  the history database, unencrypted manifests are self-asserted.
- **Ecosystem:** `mount`/browse snapshots, rclone backends, desktop clients,
  whole-disk backup, configurable compression (zstd) and chunk placement
  randomization remain stronger in the mature tools.

## Trust model

**Trusted:** the LazyBackup host, its SQLite database (run history with
`artifactSha256`, config, age vault) and the operator. The age vault stores
private identities in the local database; anyone who can read the instance
database or disk can decrypt encrypted backups. The app password protects HTTP
access, not the database at rest.

**Untrusted:** the destination storage (S3 bucket, SSH server, local disk
outside the host's control) for confidentiality and integrity.

- With encryption, the destination sees ciphertext, encrypted indexes, HMAC
  chunk ids and clear manifest metadata (archive name, chunk count/order, pack
  membership, timestamp). It cannot read chunk contents or confirm known
  content by hashing, but it can see chunk sizes and access patterns.
- With or without encryption, **when the history row is present**, a restore
  and Verify both check the manifest SHA-256 against `artifactSha256`. A
  restore verifies every chunk against its SHA-256 id (unencrypted) or age AEAD
  (encrypted), checks the decompressed archive against the sealed/unsealed
  `contentSha256` and `rawSize`, and holds back the last chunk until those
  pass; deep Verify checks every pack hash and chunk blob. A destination cannot
  make LazyBackup silently restore different content; it can only cause a
  failure or deny service.
- Without the history database (manual recovery from the destination alone),
  encrypted backups still protect chunk contents and sealed metadata via age
  (age is public-key encryption, so someone holding a recipient public key
  could encrypt a different index or manifest; the history hash is the sender
  anchor), and the manifest structure is not MACed. Unencrypted backups have no
  authenticity against a malicious destination, only integrity checks against
  hashes written by the run that created them. The manual recovery recipes
  verify `gzip -t` and `contentSha256`.
- Availability is not guaranteed against the destination: deleting or
  corrupting objects causes verification/restore failures. There is no
  append-only mode yet, so compromised destination credentials can delete
  backups.
- The incremental source catalog is a local cache: it holds metadata and chunk
  ids, not file contents, is reset when identity/excludes/source change, and is
  trusted like the host. As with restic/Borg/Duplicacy, unchanged-file reuse
  assumes the source filesystem reports honest metadata; there is no forced
  rescan option yet.
- Only one LazyBackup instance should write to a destination base. Concurrent
  writers are not prevented by a destination lock and can race with GC/repack;
  a download in progress is not leased against a concurrent GC/repack either.
- A successful backup reuses existing chunks based on the pack index and pack
  size without re-reading old pack data (like restic/Borg): corruption already
  at rest does not fail later runs that reuse it. Deep Verify and test restores
  are what detect it; restores always verify every chunk and the content hash.
- Bro Space: the sender catalog records which packs/indexes were delivered, and
  landing treats catalog entries as existing without listing the peer; if the
  peer lost its data while the sender catalog survived, a later run can reuse
  phantom chunks. Peer GC now fails closed if a history snapshot cannot be read
  or a manifest cannot be classified, but a crash between staging/upload and
  run tracking can leave an untracked peer object that GC does not discover.
  Verify is not available for peer destinations yet.
- SSH destinations do not fsync uploaded files on the remote host; remote
  listing output is capped (64 MiB) and now fails loudly when truncated. Hosts
  without `stat -c` fall back to `wc -c` sizes with mtime "now" (GC stays
  conservative); hosts without `sha256sum`/`shasum` get the upload size check
  only.
- Deep Verify validates pack hashes, every chunk blob and manifest hashes
  against history, but does not recompute each manifest's `contentSha256`
  (restores do) and cannot repair anything; a tampered encrypted index can
  still make Verify pass while the restore fails the content hash check.

### What Verify checks

- **Quick** (default): lists manifests, packs and indexes; verifies every
  manifest parses, its `store` matches its location, its sealed metadata
  decrypts when encrypted, and its SHA-256 matches the history row when one
  exists (and reports history manifests missing from the destination);
  decrypts/parses every index, checks its pack size, and confirms
  every chunk referenced by any manifest resolves to an existing pack. It does
  not read pack data.
- **Deep** (`readData=true`): everything above, plus reads every pack once and
  checks `sha256(pack bytes) == packId`, then decodes every chunk blob its
  indexes describe — unencrypted blobs must decompress and match their
  plaintext SHA-256 chunk id; encrypted blobs must pass age AEAD and decompress
  to a valid gzip member. This catches bit rot, truncation, swapped blobs,
  tampered plain indexes and tampered manifests before a restore is attempted.
  It does not recompute each manifest's `contentSha256` (restores do that) and
  cannot repair or recover damaged data.
- Verification is read-only; it never deletes or rewrites destination objects
  (the local index/manifest caches may self-heal as usual). Orphan packs,
  indexes without a pack, and packs not referenced by any manifest are
  warnings; missing or corrupt live data is an error.
- Bro Space peer destinations are not supported by Verify yet; restores verify
  every pack and chunk they pull from the peer.

## Recommended practice

- Enable failure webhooks and watch Status for failed runs.
- Run **Verify** (deep) periodically — for example from MCP/API on a schedule —
  and keep periodic test restores of the most important backups.
- Keep the instance database (run history with manifest hashes) and age vault
  backed up; encrypted backups need the matching identities from the vault.
- Treat a verification error as urgent: stop retention/GC changes on that
  destination until the missing/corrupt object is investigated, and restore
  from an older version or a linked copy.

## References

- restic: [references](https://restic.readthedocs.io/en/stable/100_references.html),
  [check / read-data](https://restic.readthedocs.io/en/stable/045_working_with_repos.html),
  [troubleshooting and repair](https://restic.readthedocs.io/en/stable/077_troubleshooting.html)
- BorgBackup: [data structures](https://borgbackup.readthedocs.io/en/stable/internals/data-structures.html),
  [security model](https://borgbackup.readthedocs.io/en/stable/internals/security.html),
  [append-only mode](https://borgbackup.readthedocs.io/en/stable/usage/notes.html#append-only-mode-forbid-compaction),
  [`borg check`](https://borgbackup.readthedocs.io/en/master/usage/check.html)
- Kopia: [architecture](https://kopia.io/docs/advanced/architecture/),
  [consistency and repair](https://kopia.io/docs/advanced/consistency/),
  [maintenance](https://kopia.io/docs/advanced/maintenance/),
  [ransomware protection](https://kopia.io/docs/advanced/ransomware-protection/)
- Duplicacy: [lock-free dedup](https://github.com/gilbertchen/duplicacy/wiki/Lock-Free-Deduplication),
  [encryption](https://github.com/gilbertchen/duplicacy/wiki/Encryption),
  [`check`](https://github.com/gilbertchen/duplicacy/wiki/check)
- Duplicati: [backup format](https://docs.duplicati.com/technical-details/understanding-backup.md),
  [local database](https://docs.duplicati.com/database-and-storage/the-local-database.md),
  [remote file locking](https://docs.duplicati.com/security-and-secrets/using-remote-file-locking.md)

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

Corruption at rest can be found before a restore needs it with **Verify**:
quick checks read metadata and indexes (plus packs already known damaged),
deep checks read every pack once and verify pack hashes and chunk blobs. Verify runs as a background job (backup
page, MCP `verify_backup`, REST, or scheduled checks), and **Repair** salvages
healthy chunks from damaged packs into fresh packs and retires damaged indexes
so the next backup uploads missing chunks again. Both work on local, SSH, S3
and Bro Space destinations. See
[Verifying a store](./dedup.md#verifying-a-store) and
[Repairing a store](./dedup.md#repairing-a-store).

## How it compares

| Dimension | LazyBackup | restic | BorgBackup | Kopia | Duplicacy | Duplicati |
|---|---|---|---|---|---|---|
| **Chunking** | FastCDC gear32, 64/128/512 KiB; `tar-member` variant cuts at each tar member | Rabin CDC, 512 KiB–8 MiB, ~1 MiB average | buzhash ~2 MiB (512 KiB–8 MiB); Borg 2 adds more chunkers | CDC (buzhash default ~4 MiB) or fixed splitters | CDC pack-and-split, 4 MiB average (1–16 MiB) | Fixed 100 KiB blocks (no CDC) |
| **Chunk ids / keys** | Plain SHA-256 of raw chunk, or HMAC-SHA256 keyed from the active age identity + config id + recipients | SHA-256 of plaintext inside encrypted indexes/headers; file names are hash of ciphertext | Keyed MAC of plaintext used as object id | Content id from cryptographic hash; HMAC secret in repository format | HMAC id from random per-repo keys | SHA-256 in local DB; remote names/key per volume |
| **Layout / index** | Packs (~16 MiB) + strict separate JSON index (`index/<packId>.idx[.age]`); manifest v2 per archive; no per-file tree | Packs (~16 MiB) with authenticated header at the end; encrypted JSON index; snapshots/trees | Append-only segment log (~500 MiB) with transactions, index/hints/integrity files; rebuildable | Blobs in packs with recoverable index at end of pack; index blobs; LAMS manifests | One file per chunk named by id; encrypted snapshot JSON per revision | `.dblock` zip volumes (≤50 MiB) with internal manifest; `.dindex`; `.dlist`; local SQLite index |
| **Encryption / compression** | age (X25519 + ChaCha20-Poly1305) per blob and index; `sealed` age metadata; gzip level 6 fixed | AES-256-CTR + Poly1305-AES; repo v2 supports zstd levels | AES-256-CTR + HMAC/BLAKE2; Borg 2 AEAD modes; lz4/zstd/zlib/lzma/obfuscate | scrypt + AES-256-GCM envelope; AES-GCM/ChaCha20-Poly1305 chunks; optional zstd/s2 | AES-GCM per chunk/snapshot; LZ4 (optional zstd) | AES Crypt per volume; zip before encryption |
| **Verification** | `Verify` and `Repair` as background jobs, cancelable and scheduled (quick weekly by default, deep opt-in). Quick checks manifests (hashes vs history), indexes, pack sizes and chunk resolution and re-reads packs already known damaged; deep (`readData`) also reads every pack, verifies pack SHA-256 and every chunk blob. Repair salvages healthy chunks into fresh packs and retires damaged indexes; on Bro Space the friend checks its own disk | `check`; `check --read-data` / subsets; `repair index/snapshots/packs` | `borg check`; `--verify-data`; `--repair` | `snapshot verify`; `content verify`; sampled or full data; limited repair | `check`, `-files`, `-chunks`, fossils/resurrect/rewrite | sampled post-backup `test`; `--full-block-verification`; `repair`; RecoveryTool |
| **Locking / append-only** | Single-writer per destination documented, not enforced by a destination lock; no append-only/WORM/soft-delete yet | Repository locks with expiry; append-only via backend/object lock | Lock roster/exclusive lock; `--append-only` / `borg serve --append-only` | Owner lock + exclusive maintenance lock; safety delays; Object Lock/restricted keys | Lock-free with two-phase fossil prune; `-exclusive` assumes sole writer | Remote file locking; Object Lock/soft-delete/PITR options |
| **GC / compaction** | Fail-closed mark-sweep; 1 h grace; index before pack; budgeted repack of dead/small packs that verifies every blob and aborts on corruption; new objects before deleting old | `forget` + `prune` mark-sweep, repack, exclusive lock | Transactional compaction with refcounts; blocked by append-only | Full/quick maintenance with owner lock and safety delays | Fossil rename then second-phase prune | Retention + volume compaction; remote lock/soft-delete |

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

- **Pack self-description:** restic packs carry an authenticated header and
  Kopia can recover an index from the pack itself. LazyBackup indexes are
  separate files. Repair can salvage chunks from packs whose index still parses
  and can re-upload a lost index from the Bro sender catalog, but it cannot
  rebuild an index from the pack bytes; a lost local index makes its chunks
  unlocatable (except from the Bro catalog or local index cache while the host
  survives). A redundant index or embedded header is future work (the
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
  landing treats catalog entries as existing without listing the peer. If the
  friend loses its data while the sender catalog survives, landing can reuse
  those chunks until Verify asks the friend's app to inspect its own disk and
  Repair forgets the stale catalog indexes (the next backup then re-uploads the
  chunks). Peer GC fails closed if a history snapshot cannot be read or a
  manifest cannot be classified. Every staged or uploaded object is tracked in
  `peer_run_objects` before it touches the mailbox or peer, and failed-run
  cleanup removes unacknowledged direct uploads too, so an interrupted run does
  not leave untracked objects behind. Verify and Repair work on peer
  destinations: the friend checks its own disk and sends back size and (for
  deep checks or known-damaged packs) SHA-256, so a deep check transfers no
  backup data. The hash is computed by the friend's program: this detects disk
  failures and lost objects, not a friend (or app) that lies. Only a restore
  proves the data.
- SSH destinations do not fsync uploaded files on the remote host; remote
  listing output is capped (64 MiB) and now fails loudly when truncated. Hosts
  without `stat -c` fall back to `wc -c` sizes with mtime "now" (GC stays
  conservative); hosts without `sha256sum`/`shasum` get the upload size check
  only.
- Deep Verify validates pack hashes, every chunk blob and manifest hashes
  against history, but does not recompute each manifest's `contentSha256`
  (restores do); a tampered encrypted index can still make Verify pass while
  the restore fails the content hash check. Repair does not invent data: chunks
  with no healthy copy are lost until a later backup uploads them again from
  the source, and an old run whose data is no longer in the source stays marked
  Damaged.

### What Verify checks

- **Quick** (default): lists manifests, packs and indexes; verifies every
  manifest parses, its `store` matches its location, its sealed metadata
  decrypts when encrypted, and its SHA-256 matches the history row when one
  exists (and reports history manifests missing from the destination);
  decrypts/parses every index, checks its pack size, and confirms every chunk
  referenced by any manifest resolves to an existing pack. A quick check also
  re-reads the packs already known to be damaged from the previous finished
  check, so known damage stays visible until it is repaired. It does not read
  other pack data, so it cannot see a byte changed in place within a pack of
  the same size; that needs a deep check.
- **Deep** (`readData=true`): everything above, plus reads every pack once and
  checks `sha256(pack bytes) == packId`, then decodes every chunk blob its
  indexes describe — unencrypted blobs must decompress and match their
  plaintext SHA-256 chunk id; encrypted blobs must pass age AEAD and decompress
  to a valid gzip member. This catches bit rot, truncation, swapped blobs,
  tampered plain indexes and tampered manifests before a restore is attempted.
  It does not recompute each manifest's `contentSha256` (restores do that) and
  cannot rebuild lost data.
- Verification is read-only; it never deletes or rewrites destination objects
  (the local index/manifest caches may self-heal as usual). Orphan packs,
  indexes without a pack, and packs not referenced by any manifest are
  warnings; missing or corrupt live data is an error.
- **Bro Space** peer destinations are supported. Metadata comes from the
  sender catalog (and live history manifests); the friend's app inspects the
  files on its disk: existence and size for a quick check, plus SHA-256 for a
  deep check or a pack already known to be damaged. A mailbox check stays
  `waiting` until the friend syncs, survives a restart and expires after 7 days
  (failed, no alert); a direct peer answers synchronously. The friend's app
  must support object checks (`object-check` in its ping); an older app gets a
  clear error asking to update. Files not yet delivered are skipped with a
  warning. Because the hash is computed by the friend's program, this detects
  disk failures and lost objects, not a lying friend or app; only a restore
  proves the data.

### What Repair does

Repair is available after a finished verification found repairable damage
(damaged packs or indexes, or a peer manifest missing/corrupt). It runs as a
background job and is exclusive with backups, restores and linked copies of
that backup (409 while any is active). It never invents data.

- **Local, SSH and S3:** it re-checks the candidate packs (healthy ones stay
  untouched), re-reads unreadable indexes twice before declaring them bad, and
  copies every healthy chunk that has no other healthy location out of damaged
  packs into new packs. New packs and their indexes are uploaded before any
  damaged index is deleted; damaged packs themselves are never deleted by
  repair (they become orphans for GC). Chunks lost without a healthy copy are
  reported; the next backup uploads them again if the source still has them,
  and old runs that need them stay marked Damaged.
- **Bro Space:** it re-uploads lost/damaged indexes and manifests from a good
  sender-catalog copy, deletes/tombstones damaged packs and their indexes on
  the friend (honouring open recalls), and for a pack missing on the friend
  only forgets its catalog index locally — nothing is deleted there, in case
  the friend's disk was not mounted. The next backup uploads missing chunks
  again.
- **GC safety:** repacking verifies every chunk before copying it into a new
  pack; a corrupt chunk aborts the repack instead of being laundered into a
  pack with a fresh valid hash. Run a deep Verify and Repair.

## Recommended practice

- Enable failure webhooks and watch Status for failed runs; verification
  problems also send `backup.verify_failed` once per new set of damage.
- Turn on the scheduled deep check (Settings → Data & maintenance →
  Deduplicated storage checks: quick weekly by default, deep off by default)
  and keep periodic test restores of the most important backups. Deep checks
  on S3 can incur egress cost, so pick an interval that fits.
- After Verify finds damage, run Repair, then a new backup so lost chunks are
  uploaded again.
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

# Bro Space

Bro Space is 1:1 reciprocal backup storage with a friend: you keep encrypted backups on their disk, and they can keep theirs on yours. Pair from **Settings → Bro Space** with an invite code. Your friend either runs **LazyBro** (a small outbound-only agent) or another LazyBackup. Backups to a peer are always age-encrypted, and a run only counts as delivered once the friend confirms it stored the backup.

Deduplicated storage (`enableDedup`) is supported for Bro Space destinations. Packs, pack indexes and the manifest are staged (mailbox) or uploaded (direct) as separate age-encrypted objects under the destination's `.lazybackup-chunks/` and version folder (~3 objects for a typical daily run). A run counts as delivered only once every one of its objects has been ACKed by the friend; while waiting, History shows delivery progress (`N of M files delivered`) and Bro Space counts it as one pending backup.

The sender keeps a local catalog of the indexes and manifests it uploaded (never pack data). Restoring a deduplicated backup reads that catalog, or after a disaster fetches the manifest and the missing indexes named by its `packs` hint from the friend and rebuilds the catalog. Whole packs are then read from staging, downloaded directly, or recalled from the friend (one recall per pack, `expected_sha256` checked, 4 MiB upload chunks). If packs are not ready, restore/download answers HTTP 202 with `Waiting for <friend> to send X of Y packs` and continues once the friend uploads them. Peer chunk GC runs after retention with `repack: false` (no pack rewriting via recalls): dead packs and indexes are tombstoned (mailbox) or deleted (direct), never while a recall is open, and dead staged copies plus catalog copies of removed manifests are cleaned up. See [`docs/dedup.md`](dedup.md).

## LazyBro

See [`bro/README.md`](../bro/README.md). Your friend installs LazyBro, pastes your invite, picks a folder, and leaves it running. If they’re offline for a bit, that’s fine — backups still succeed and catch up later.

## Bro Space + Tailscale (CGNAT)

If friends can’t reach your LazyBackup from outside your network, Tailscale on **your** host is a common fix. LazyBackup does **not** ship Tailscale in the image (~50MB+). Use one of:

1. **Host Tailscale (keeps LAN `:3000`)** — install Tailscale on the machine, uncomment the `/var/run/tailscale` volume in `docker-compose.yml`, open Settings → Bro Space → **Use this address**.
2. **Compose overlay** — create an auth key, set `TS_AUTHKEY` in `.env`, then:

```bash
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d
```

   The app shares the Tailscale network namespace (`http://100.x.x.x:3000`). Host port publish is disabled in that mode.

# Bro Space

Bro Space is 1:1 reciprocal backup storage with a friend: you keep encrypted backups on their disk, and they can keep theirs on yours. Pair from **Settings → Bro Space** with an invite code. Your friend either runs **LazyBro** (a small outbound-only agent) or another LazyBackup. Backups to a peer are always age-encrypted, and a run only counts as delivered once the friend confirms it stored the backup.

Deduplicated storage (`enableDedup`) is supported for Bro Space destinations. Packs, pack indexes and the manifest are staged (mailbox) or uploaded (direct) as separate age-encrypted objects under the destination's `.lazybackup-chunks/` and version folder (~3 objects for a typical daily run). A run counts as delivered only once every one of its objects has been ACKed by the friend; while waiting, History shows delivery progress (`N of M files delivered`) and Bro Space counts it as one pending backup. Each object is tracked before it touches the mailbox or peer, so a failed run cleans up even an upload whose response was lost.

The sender keeps a local catalog of the indexes and manifests it uploaded (never pack data). Restoring a deduplicated backup reads that catalog, or after a disaster fetches the manifest and the missing indexes named by its `packs` hint from the friend and rebuilds the catalog. Whole packs are then read from staging, downloaded directly, or recalled from the friend (one recall per pack, `expected_sha256` checked, 4 MiB upload chunks). If packs are not ready, restore/download answers HTTP 202 with `Waiting for <friend> to send X of Y packs` and continues once the friend uploads them. Peer chunk GC runs after retention with `repack: false` (no pack rewriting via recalls): dead packs and indexes are tombstoned (mailbox) or deleted (direct), never while a recall is open, and dead staged copies plus catalog copies of removed manifests are cleaned up. See [`docs/dedup.md`](dedup.md).

### What your friend really holds

- A run is **stored** only when every object it needs has arrived, including packs it shares with an earlier run that are still waiting here.
- **Retention never removes the last version your friend has** while newer ones are only waiting. Your friend may therefore hold one version more than you keep until a newer one arrives. If their disk is too full for the new version, free space or raise the quota; the old one stays.
- While your friend is offline, versions that retention drops before they were picked up free their waiting copy at once (parts of deduplicated backups follow with the next run), so the waiting area does not keep growing.
- **After a disconnect or a new pairing** nothing stored before is reused until your friend's app has listed what it still has. Versions it no longer has are marked as removed in History, and the next backup uploads what is missing. LazyBro deletes its copies when it disconnects, so those are marked right away. An app too old to send the list gets one full upload.
- Large backlogs are handed over in pages (up to 500 objects per sync), so they need several syncs.

### Verify and repair on Bro Space

**Verify** works on deduplicated Bro Space destinations. LazyBackup checks the sender catalog's manifests and indexes against the live history, then asks the friend's app to inspect each delivered object on the friend's disk: existence and size for a quick check, plus SHA-256 for a deep check (or a pack already known damaged). Only the check results travel back, never backup data. The friend's app must support object checks (it announces `object-check` in its status ping); an older LazyBro or LazyBackup answers with a clear message asking to update it. For the mailbox transport the check stays `waiting` until the friend syncs; the row survives restarts and expires after 7 days (failed, without an alert). Direct transport answers during the request (`POST /api/peers/store/check`).

**Repair** for a peer re-uploads lost or damaged indexes and manifests from a good sender-catalog copy, deletes or tombstones damaged packs and their indexes on the friend (skipping anything under an open recall), and for a pack missing on the friend only forgets its catalog index locally — nothing is deleted there, in case the disk was not mounted. The next backup uploads the lost chunks again. Repair is exclusive with backups, restores and linked copies of that backup (409).

The hash is computed by the friend's app. This detects disk failures and lost objects, not a friend (or app) that lies; only a restore proves the data.

## Instance recovery kit

If you store a LazyBackup **instance backup** (with its required archive passphrase) on a Bro Space friend, you can rebuild a lost instance from that copy. On a locked instance (app password or passkey), open the friend's card in **Settings → Bro Space → Recovery kit** and confirm with your password or a passkey step-up. The kit starts with `lbrk1.` and contains the peer token needed to recreate that friend link, so keep it secret and store it together with the archive passphrase. Older pairs may first rotate the peer token and wait for the friend's LazyBro to pick it up before the kit is shown.

On a **fresh install** (no friends, no backup configs), open `/recover` and choose **From a friend** (the page also accepts an uploaded archive or one from S3 or an SSH server), paste the kit and wait for the friend's LazyBro to report its stored instance archives while this instance is reachable at the same address as before. Choose an archive (`lazybackup-instance-<timestamp>.tar.gz.age`) and fetch it (the friend's app uploads it; waiting can take up to 24 h while they are offline), then enter the archive passphrase. LazyBackup validates the archive, stages only the database (`data.db` plus any `-wal`/`-shm` sidecars) next to the live data file, and swaps it in on the next restart while keeping the previous database as `data.db.pre-restore-<timestamp>*`. Log in with the old app password and check your backups and friends. Schedules stay paused until you press **Resume schedules**; do that once the original instance is off ([why](./install.md#schedules-start-paused)). If the swap is interrupted, the next start finishes it. Limits: `/recover` refuses a non-fresh instance, needs the friend's app online at some point and the archive passphrase, and does not include key files that were referenced only by path (same as instance backups).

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

## Bro Space over Cloudflare Tunnel + Access

A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) gives your LazyBackup an `https://` address without opening a port, and it works behind CGNAT. [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) then puts a login wall in front of the panel. Only the Bro Space endpoints bypass it, and they authenticate every request themselves (peer Bearer tokens, one-time invite secrets).

**1. Tunnel.** Keep LazyBackup on loopback (`-p 127.0.0.1:3000:3000`) and point `cloudflared` at it:

```yaml
# cloudflared config.yml
ingress:
  - hostname: lb.example.com
    service: http://localhost:3000   # http://lazybackup:3000 when cloudflared runs in the same compose project
  - service: http_status:404
```

Set `AUTH_COOKIE_SECURE=true` and `AUTH_PUBLIC_URL=https://lb.example.com` (passkeys), then put `https://lb.example.com` in Settings → Bro Space as your address so new invites carry it. Leave `AUTH_TRUST_PROXY` unset: Cloudflare keeps a client-sent `X-Forwarded-For` at the front of the header.

**2. Access applications.** Access applies the most specific matching path, so create two self-hosted applications:

| Application | Policy | Covers |
|---|---|---|
| `lb.example.com` | **Allow** (your email or identity provider) | The panel, `/api/*` and `/mcp` |
| `lb.example.com/api/peers/pair`, `lb.example.com/api/peers/agent/*`, `lb.example.com/api/peers/store`, `lb.example.com/api/peers/store/*` | **Bypass** (Everyone) | Bro Space traffic |

| Path | Called by |
|---|---|
| `/api/peers/pair` | LazyBro or the friend's LazyBackup when accepting your invite |
| `/api/peers/agent/*` | LazyBro (mailbox pull, ACK, recall) and a full LazyBackup peer's sync worker |
| `/api/peers/store`, `/api/peers/store/*` | LazyBro backing up its own folders here, and a full LazyBackup peer using the **direct** transport |

Optionally bypass `/api/health` for uptime checks. Keep the app password set anyway, as a second lock behind Access. Agents and MCP clients cannot complete the Access login: give them an [Access service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) if the client can send its headers, or reach `/mcp` over your LAN or Tailscale.

**3. Limits to know.**

- **Request bodies are capped at 100 MB** on Cloudflare Free and Pro plans (200 MB Business, 500 MB Enterprise). The default **mailbox** transport works: your friend downloads backups (responses are not capped) and recall uploads are sent in 4 MiB chunks. Two uploads go over the cap and fail:
  - a LazyBro backing up **its own folders** to you (512 MiB parts),
  - a full LazyBackup peer using the **direct** transport to reach you (whole archives).

  Use Tailscale for those.
- **Bot Fight Mode, Browser Integrity Check and WAF challenges** can answer LazyBro (not a browser) with a challenge page. Add a WAF skip rule for `/api/peers/*` if pairing or sync fails with an HTML response.

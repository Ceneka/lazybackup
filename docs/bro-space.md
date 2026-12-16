# Bro Space

Bro Space is 1:1 reciprocal backup storage with a friend: you keep encrypted backups on their disk, and they can keep theirs on yours. Pair from **Settings → Bro Space** with an invite code. Your friend either runs **LazyBro** (a small outbound-only agent) or another LazyBackup. Backups to a peer are always age-encrypted, and a run only counts as delivered once the friend confirms it stored the backup.

Deduplicated storage (`enableDedup`) is **not supported** for Bro Space destinations yet: backups to a friend are stored as whole encrypted archives, and the form disables the option when the destination is a peer.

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

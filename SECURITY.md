# Security

## Supported versions

Security fixes target the latest `main` and published `ghcr.io/ceneka/lazybackup` images (tagged releases; `:latest` moves with `v*`). Older tags may not receive backports.

## Reporting a vulnerability

**Do not open a public GitHub issue for security bugs.**

Email the maintainer via the contact listed on the GitHub profile for [Ceneka/lazybackup](https://github.com/Ceneka/lazybackup), or open a [private GitHub security advisory](https://github.com/Ceneka/lazybackup/security/advisories/new) if available.

Include:

- Affected version / image tag
- Impact (e.g. auth bypass, secret leak, remote code execution)
- Reproduction steps or a minimal PoC
- Whether a fix is already known

You should get an acknowledgement within a few days. Please give a reasonable window before public disclosure.

## Hardening checklist

Do these before the instance is reachable from anything you do not trust:

- **Close the door first.** Compose and the quick-start command publish port 3000 on `127.0.0.1` only by default, and a fresh instance still has **no password** until you set one. Keep it on loopback (`BIND_ADDRESS=127.0.0.1`, the default, or `-p 127.0.0.1:3000:3000`) until you set an app password and/or a passkey in **Settings → Sign-in & access**; opening it to the LAN (`BIND_ADDRESS=0.0.0.0`) or a proxy before that lets anyone who reaches it claim the instance. Unraid's template publishes on the LAN, so set the password immediately after install. The first-run prompt warns when it was opened through a non-loopback address.
- **Mount only the SSH keys backups need.** Point `SSH_KEYS_PATH` at a dedicated directory (e.g. `./lazybackup-ssh`) instead of `~/.ssh`; the container can read every key in that directory.
- **The Docker socket is root-equivalent.** The official image includes the Docker CLI, so mounting `/var/run/docker.sock` gives LazyBackup the same control as root on the host. Only mount it on an instance protected by an app password and/or passkeys that is not reachable from the internet; treat it as host root. If you do not want to grant that, add the host itself as an SSH server instead (no socket) — see [Docker volumes](./docs/docker-volumes.md).
- **HTTPS settings only behind HTTPS.** Set `AUTH_COOKIE_SECURE=true` and `ENABLE_HSTS=true` only when every request is HTTPS (HSTS is usually better at the reverse proxy). On plain HTTP they break login or pin browsers to a broken origin.
- **Proxy trust is opt-in.** Set `AUTH_TRUST_PROXY=true` only behind a proxy that **overwrites** `X-Forwarded-Host` / `X-Forwarded-Proto` / `X-Forwarded-For`, and set `AUTH_PUBLIC_URL=https://backup.example.com` so passkeys use the right origin.
- **Never echo secrets in pre-backup commands.** Their output is stored in the run's history log (readable from History and by `remote_exec` API tokens). Use credentials already stored in the app instead.
- **Bro Space through a tunnel.** Mailbox transfers move in **4 MiB chunks**, so proxy request-body caps are not the limit; very large pulls and downloads still depend on the proxy's response limits and timeouts. Keep Bro Space on Tailscale/LAN for big datasets. Public peer URLs must be `https://`; plain `http://` is accepted only for Tailscale, or for LAN when `ALLOW_PRIVATE_PEER_URLS=true`.
- **Keep the TOFU pins.** The SSH `known_hosts` file defaults next to `DATABASE_URL` (`ssh_known_hosts`); set `LAZYBACKUP_KNOWN_HOSTS` to put it on persistent storage.

## Operator notes

- **Set a password or passkey before exposing the instance.** First-run “Skip” leaves every server, key, and setting visible to anyone who can reach the URL — and the first visitor can claim the instance by setting a password. A persistent banner reminds you until it is locked.
- Prefer an **app password** and/or **passkeys** on any instance exposed beyond localhost.
- Set `AUTH_COOKIE_SECURE=true` behind HTTPS.
- **CSRF / content type:** cookie sessions only accept state-changing requests from the same origin, and API mutations with a body must be `application/json`. If you use a reverse proxy, set `AUTH_PUBLIC_URL` (or `AUTH_TRUST_PROXY=true` so `X-Forwarded-Host`/`X-Forwarded-For` are honoured). Never trust forwarded headers without one of those.
- **Durable credentials require step-up:** creating an API token or registering a passkey asks for the current password (or a fresh passkey assertion) while the instance is locked. Changing the password can optionally revoke every API token in one click.
- Treat **API tokens** and Bro Space peer tokens as secrets; revoke compromised tokens in Settings. A **read_only** token can only test stored endpoints by id — ad-hoc probe endpoints (including MCP `test_database`) are denied to prevent SSRF / port scanning.
- Age vault private identities stay on the instance — export and store offline for disaster recovery; losing all identities means encrypted backups cannot be decrypted.
- Instance meta-backups include secrets; protect the destination and prefer passphrase wrap.
- `GET /api/settings/export` masks webhook/ping URLs to scheme + host and replaces bodies with `***`; it still reveals infrastructure shape, so treat it as operator-only.

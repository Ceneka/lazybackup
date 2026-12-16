# Notifications

## Failure notifications

Under **Settings → Notifications**, configure a failure webhook:

- **Method** — `GET`, `POST`, or `PUT`
- **URL / headers / body** — support `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{errorMessage}}`, `{{endedAt}}`, `{{retryAttempts}}`)
- **Presets** — Default JSON, Discord, Telegram, Gotify, Uptime Kuma (push), ntfy, Slack

Empty body (POST/PUT) sends the built-in JSON:

```json
{
  "event": "backup.failed",
  "backupName": "Daily DB",
  "configId": "…",
  "historyId": "…",
  "errorMessage": "…",
  "endedAt": "2026-08-10T12:00:00.000Z"
}
```

HTTPS is required (`http://` only for localhost/LAN). With `ALLOW_LAN_WEBHOOKS=true` (the default), plain LAN hostnames such as `http://ntfy:80`, `http://homeassistant:8123/hook` or `http://nas.lan/…` are accepted and checked after DNS: a private/CGNAT answer is allowed, a public one is refused. Set `ALLOW_LAN_WEBHOOKS=false` to require public HTTPS. Empty URL disables notifications. Use **Send test notification** to verify.

**Scheduled retries defer alerts:** when a scheduled/catch-up/retry run fails and automatic retries are still available, the run record stays `failed` with a "retrying" warning and no webhook fires yet. The alert is sent once retries are exhausted, the error is not retryable, the config is disabled, or a retry can no longer be queued; `{{retryAttempts}}` reports how many retries ran. A later successful run (automatic retry or manual) marks the failed attempt **Recovered by retry** and sends no failure webhook. Retry chains survive a restart: if LazyBackup restarts while a retry is pending, startup re-arms future retries and queues overdue/pending ones shortly after boot through the same run queue with a small per-backup stagger; chains whose failure ended more than 24 hours ago (or whose config was disabled/deleted, a newer run already started, retries were exhausted, or the error is no longer retryable) resolve as exhausted and send one failure webhook per chain with `{{retryAttempts}}` unless another run already resolved the row. Manual runs, linked copies and restores notify immediately as before; operator cancels stay silent and time-limit cancels still notify immediately.

## Success pings

Also under **Settings → Notifications**, optionally configure a **success ping** (Healthchecks.io / Uptime Kuma style):

- Defaults to **GET** (paste your check’s ping URL); `POST` and `PUT` are accepted
- Same URL rules and optional `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{endedAt}}`)
- Presets — Healthchecks.io, Uptime Kuma (up), Gotify, Default JSON (POST)
- Empty URL disables pings; failures never fail the backup (fire-and-forget)
- For **Bro Space** destinations, the ping is deferred until the friend's LazyBro confirms it stored the backup (verified ACK). A backup that is only staged is `waiting`, not delivered; an offline friend is soft status, never a failure webhook.
- Use **Send test ping** to verify

POST/PUT with an empty body sends `{"event":"backup.succeeded",…}`.

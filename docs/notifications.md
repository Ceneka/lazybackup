# Notifications

## Failure notifications

Under **Settings → General**, configure a failure webhook:

- **Method** — `GET`, `POST`, or `PUT`
- **URL / headers / body** — support `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{errorMessage}}`, `{{endedAt}}`)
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

## Success pings

Also under **Settings → General**, optionally configure a **success ping** (Healthchecks.io / Uptime Kuma style):

- Defaults to **GET** (paste your check’s ping URL); `POST` and `PUT` are accepted
- Same URL rules and optional `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{endedAt}}`)
- Presets — Healthchecks.io, Uptime Kuma (up), Gotify, Default JSON (POST)
- Empty URL disables pings; failures never fail the backup (fire-and-forget)
- For **Bro Space** destinations, the ping is deferred until the friend's LazyBro confirms it stored the backup (verified ACK). A backup that is only staged is `waiting`, not delivered; an offline friend is soft status, never a failure webhook.
- Use **Send test ping** to verify

POST/PUT with an empty body sends `{"event":"backup.succeeded",…}`.

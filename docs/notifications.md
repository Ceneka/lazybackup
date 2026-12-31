# Notifications

## Failure notifications

Under **Settings → Notifications**, configure the **Main webhook**:

- **Method** — `GET`, `POST`, or `PUT`
- **URL / headers / body** — support `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{restoreId}}`, `{{restoreTarget}}`, `{{errorMessage}}`, `{{endedAt}}`, `{{retryAttempts}}`, `{{title}}`, `{{serverName}}`, `{{source}}`, `{{destination}}`, `{{url}}`, `{{instanceName}}`)
- **Presets** — Default JSON, Discord, Telegram, Gotify, Uptime Kuma (push), ntfy, Slack. Text presets print the server name and link.

Empty body (POST/PUT) sends the built-in JSON:

```json
{
  "event": "backup.failed",
  "backupName": "Daily DB",
  "configId": "…",
  "historyId": "…",
  "errorMessage": "…",
  "endedAt": "2026-08-10T12:00:00.000Z",
  "serverName": "box",
  "source": "box: /srv/app",
  "destination": "This host: /backups/app",
  "url": "https://backup.example.com/history/…",
  "instanceName": "Home"
}
```

Every backup, restore and verify event carries the same extra fields: `serverName` (the source server’s name, or `This host`), readable `source` and `destination` (never secrets), `url` (the run page, or the backup page for verify events and backups without a run) and `instanceName` (default `LazyBackup`). Custom URL/header/body templates keep working unchanged; the new tags are empty when unknown.

`backup.containers_not_started` is sent when containers stopped for a backup could not be started again after 3 retries; the payload adds `host` and `containers`, and `errorMessage` names both. A successful run stays successful with a `WARNING: Containers not started on …` line in its log; a failed run appends the message to its error.

- `instanceName` and `publicUrl` are in **Settings → Notifications → Name and links in alerts**. `publicUrl` must be a plain `http(s)://host[:port]` origin. When empty, `AUTH_PUBLIC_URL` is used; without either, alerts contain no link.
- `restore.failed` payloads add `restoreId` and `restoreTarget`; `backup.overdue` has `historyId` (last run or `""`), and `backup.verify_failed` uses `historyId` for the verification run id.

## More channels: email and extra webhooks

**More channels** (below the main webhook, backed by `notification_channels`) adds any number of extra webhook or email targets. Each channel has a name, enabled switch, its own config and its own list of events:

- `backup.failed`, `backup.overdue`, `backup.verify_failed`, `backup.restore_test_failed`, `backup.containers_not_started`, `restore.failed`, `instance.startup_failed`, and `backup.warning`
- All failure events go through one dispatcher: the main webhook plus every enabled channel subscribed to the event. One failing channel never blocks another.
- The main webhook settings are unchanged and keep their behaviour. It gets every failure event directly; `backup.warning` is **off** for it by default (setting `failureWebhookWarnings`, toggle in the main webhook card). Channels choose events individually, including `backup.warning`.
- Undelivered alerts are stored in the outbox per target (the main webhook keeps its old key; each channel gets its own key), so an outage on one channel does not block resending another. Alerts queued by older versions are still delivered to the main webhook. Overdue, verify and restore-test streak dedupe works with only a channel configured; the Status “no failure alerts” check counts enabled channels subscribed to any failure event.
- Email channels use SMTP: host, port, TLS mode (`none`, `starttls`, `implicit`), optional user/password, `from`, one or more `to`. Messages are sent with `nodemailer` as plain text plus a simple HTML table; every value is escaped, the subject is `[LazyBackup] <title>`, and header values are validated to prevent injection. The password is never returned by the API (`hasPassword`), never exported in the config export, and is scrubbed from errors and logs. A blank password on update keeps the saved one; `null` clears it.
- SMTP hosts follow the same private-address policy as webhooks: LAN/private SMTP servers work while `ALLOW_LAN_WEBHOOKS=true` (the default), and link-local/metadata addresses are always refused. Set `ALLOW_LAN_WEBHOOKS=false` to require public addresses.
- **Send test** (main webhook, ping, saved channel or unsaved channel form) returns the real scrubbed reason on failure — HTTP status, DNS resolution, TLS, timeout or SMTP reply — instead of a generic error.

REST: `GET|POST /api/settings/channels`, `GET|PUT|DELETE /api/settings/channels/:id`, `POST /api/settings/channels/:id/test` (and `/api/settings/channels/test` for unsaved form values). All use the normal settings permissions: reads for `read_only` tokens, writes only for a browser session or a write token. MCP exposes read-only `get_notification_channels`; settings writes (CRUD/test) are not available over MCP, same as other settings.

## Backup warnings

A backup that succeeds but logs a warning (`has_warnings`, for example changed or vanished files, retention or post-command trouble) sends `backup.warning` (title `Backup finished with warnings`, `errorMessage` starts with the first warning). It is off for the main webhook by default (`failureWebhookWarnings`) and can be selected per channel. It is sent only after a run is delivered: a Bro Space backup still waiting for the friend is not announced until the verified ACK. Prometheus exposes `lazybackup_backup_last_run_warnings` (1 when the latest completed run had warnings, 0 when clean, omitted before any run finishes).

HTTPS is required (`http://` only for localhost/LAN). With `ALLOW_LAN_WEBHOOKS=true` (the default), plain LAN hostnames such as `http://ntfy:80`, `http://homeassistant:8123/hook` or `http://nas.lan/…` are accepted and checked after DNS: a private/CGNAT answer is allowed, a public one is refused. Set `ALLOW_LAN_WEBHOOKS=false` to require public HTTPS. Empty URL disables the main webhook (extra channels still send). Use **Send test notification** to verify.

**Scheduled retries defer alerts:** when a scheduled/catch-up/retry run fails and automatic retries are still available, the run record stays `failed` with a "retrying" warning and no webhook fires yet. The alert is sent once retries are exhausted, the error is not retryable, the config is disabled, or a retry can no longer be queued; `{{retryAttempts}}` reports how many retries ran. A later successful run (automatic retry or manual) marks the failed attempt **Recovered by retry** and sends no failure webhook. Retry chains survive a restart: if LazyBackup restarts while a retry is pending, startup re-arms future retries and queues overdue/pending ones shortly after boot through the same run queue with a small per-backup stagger; chains whose failure ended more than 24 hours ago (or whose config was disabled/deleted, a newer run already started, retries were exhausted, or the error is no longer retryable) resolve as exhausted and send one failure webhook per chain with `{{retryAttempts}}` unless another run already resolved the row. Manual runs, linked copies and restores notify immediately as before; operator cancels stay silent and time-limit cancels still notify immediately.

**Alerts that could not be sent are sent again.** An outage often breaks the backup and the webhook together, so failure alerts (`backup.failed`, `restore.failed`, `backup.verify_failed`, `backup.restore_test_failed`, `backup.containers_not_started`) are stored until the endpoint accepts them. The 10-minute checker resends them after 10, 20 and 40 minutes and then hourly, also after a restart. An alert is dropped, with a line in the container log, after 3 days or 80 attempts; the newest 200 are kept.

**Interrupted runs alert too.** A run that was in progress when LazyBackup stopped is marked failed at the next start. A scheduled run is then retried like any other failed scheduled run (the attempt number is kept, so a backup that crashes the process stops at the configured number of retries) and alerts if the retries run out; a manual run or linked copy sends `backup.failed` right away.

**A retry that cannot start** (a restore, repair or linked copy of the same backup is running) waits 10 minutes and tries again, up to 12 times, and then sends the alert.

## Startup failure alert

If LazyBackup cannot finish starting (for example the disk is too full to copy the database before an upgrade), no backup runs. The process stays up so you can read the log, `GET /api/health` answers `503`, Docker marks the container unhealthy after the health check's start period (10 minutes, so a long upgrade is not mistaken for a failure), and notification targets receive `event: "instance.startup_failed"` when the database can still be read. The same failure is sent at most once a day, however often the container restarts. The reason is in `errorMessage` and in the container log, never in the public health answer.

## Failed restore alerts

A restore job that finishes failed (from History/API or MCP `restore_history`) sends the same failure event with `event: "restore.failed"`. The payload includes the usual fields plus `restoreId` and a human `restoreTarget` (for example `box · /srv/app`, `database app`, or `S3 · prefix`), exposed as `{{restoreId}}` and `{{restoreTarget}}`; `{{title}}` is `Restore failed`, so the existing presets show the right heading. Fire-and-forget: a broken webhook never changes a restore's result. Notifications are **not** sent for a user cancel, a pending Bro recall (`waiting`, retried later) or synchronous 4xx validation errors before the job starts. Restore rows still `running` when LazyBackup starts are marked failed as interrupted and each sends one `restore.failed` on that transition (a later restart does not duplicate it).

## Verification failure alerts

The same failure webhook also receives `backup.verify_failed` when verification of a deduplicated backup finishes with problems and the damage differs from the previous finished check of that backup (the same damaged packs/indexes and issue codes do not alert again). This covers checks started manually, scheduled, and the follow-up check of a repair. The payload uses the usual fields: `event: "backup.verify_failed"`, `historyId` = the verification run id, `errorMessage` summarizing up to three problems, and `title: "Backup verification found problems"`. If a scheduled check keeps failing to complete, one `backup.verify_failed` is sent once no completed check of that kind has landed for 3× its interval (deduped in the `dedupVerifyAlertState` setting). A Bro Space check that is only `waiting` for the friend is soft status: a waiting check that expires after 7 days fails without a webhook.

Configure how often checks run under **Settings → Data & maintenance → Deduplicated storage checks** (quick default 7 days, deep default off).

## Restore test failure alerts

Configured notification targets also receive `backup.restore_test_failed` when a restore
test fails to load the backup (a real restore failure, not user cancellation
and not an `unavailable` outcome such as no Docker, a missing image/extension,
not enough disk space, a timeout or a backup changing during the test).
It fires once per failing streak: only a successful test ends the streak;
repeated failures, cancellations, `unavailable` outcomes and tests interrupted
by a restart neither alert nor break the streak. The usual tags apply
(`title: "Backup restore test failed"`, `historyId` = the restore test's
verify run id, `errorMessage` includes the plain summary). Unavailable
scheduled restore tests are shown as a Status warning instead and never send
this webhook.

## Overdue backup alerts

A cron schedule that silently stops running never produces a failed run, so the configured notification targets can also notify when a backup becomes **overdue**:

- Toggle **Alert when a backup is overdue** under **Settings → Notifications** (setting `overdueAlertsEnabled`, default `true`) next to the failure webhook.
- Uses the same rule as the dashboard/Status/metrics overdue badge: an enabled, non-copy backup with no **successful** run since the schedule expected one, plus a 2-hour grace period. The expected time comes from the real cron fires around the last success (or the creation time, if none succeeded), so a weekday-only schedule is not overdue on a Sunday. Failed and interrupted runs do not count as a backup.
- A backup whose latest run failed on schedule already sent `backup.failed`, so it shows as overdue but sends no overdue alert on top. If its runs stop as well, the overdue alert fires.
- **A run that seems stuck** is reported once with the same event: it has been running for longer than the schedule interval plus 2 hours, and for at least 24 hours. LazyBackup does not stop it, because a first upload can take days; set a run time limit on the backup if you want that.
- The checker runs in-process ~5 minutes after startup (after missed-run catch-up has had a chance) and every 10 minutes after that.
- The webhook fires **once per overdue stretch**; the dedupe reference (end of the last successful run, `createdAt`, or `running:<run id>` for a stuck run) is stored in the `overdueAlertState` settings entry. A new successful run resets the cycle, so a later overdue stretch alerts again.
- Payload: `event: "backup.overdue"`, `backupName`, `configId`, `historyId` (id of the last run, or `""` when it never ran), `errorMessage` (for example `Backup is overdue: no successful run since <date in the app timezone> (the next one was due <date>)`), and `endedAt` (when the alert was generated). The same `{{tags}}` apply, so `{{event}}` is `backup.overdue` and presets that show `{{errorMessage}}` work as-is.
- If no alert target (main webhook or a channel subscribed to `backup.overdue`) is configured nothing is sent and nothing is marked as alerted, so configuring one later still alerts currently-overdue backups. If delivery fails on every target, the config stays unmarked and the next check retries.

## Success pings

Also under **Settings → Notifications**, optionally configure a **success ping** (Healthchecks.io / Uptime Kuma style):

- Defaults to **GET** (paste your check’s ping URL); `POST` and `PUT` are accepted
- Same URL rules and optional `{{tags}}` (`{{event}}`, `{{backupName}}`, `{{configId}}`, `{{historyId}}`, `{{endedAt}}`, `{{serverName}}`, `{{source}}`, `{{destination}}`, `{{url}}`, `{{instanceName}}`)
- Presets — Healthchecks.io, Uptime Kuma (up), Gotify, Default JSON (POST)
- A backup can also have its own **Success ping URL** in the backup form (Advanced/Limits); it is sent as well as the global one. Both use GET-style ping semantics (the per-backup URL supports tags) and both retry 3 times with short backoff (0.5 s, 1 s, 2 s) on network errors and 5xx replies; 4xx replies and invalid URLs are not retried.
- Empty URL disables pings; failures never fail the backup (fire-and-forget)
- For **Bro Space** destinations, the ping (and `backup.warning`) is deferred until the friend's LazyBro confirms it stored the backup (verified ACK). A backup that is only staged is `waiting`, not delivered; an offline friend is soft status, never a failure webhook.
- Use **Send test ping** to verify; a failed test returns the real scrubbed reason (HTTP status, DNS, TLS, timeout).

POST/PUT with an empty body sends `{"event":"backup.succeeded",…}` including the same extra fields (`serverName`, `source`, `destination`, `url`, `instanceName`).

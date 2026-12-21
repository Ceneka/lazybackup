# HTTP API notes

## Secrets in the API

`GET` responses for servers, S3 profiles, and backups **never include** passwords, SSH private keys, S3 secret keys, or DB passwords. SSH key responses never include the PEM (`hasPrivateKeyContent` is a flag only). Bearer/MCP callers get a masked S3 `accessKeyId` (cookie sessions keep it for the edit form). Flags such as `hasPassword` / `hasPrivateKey` / `hasSecretAccessKey` / `hasDbPassword` tell the UI a secret is stored. On edit, leave those fields blank to keep the existing value.

`GET /api/settings/export` is advertised as non-secret: it drops auth/age secrets, masks webhook headers, and reduces webhook/success-ping URLs to scheme + host (their paths/queries often contain bot tokens or check UUIDs) and bodies to `***`.

## API conventions

Settings writes use `POST /api/settings` (`GET` lists current values with secrets stripped; `DELETE`
removes a key). `GET /api/backups/:id` exposes the last validate result as
`lastValidation: { ok, at, checks }`, not flat `lastValidatedAt` fields. Schedules are validated as
5-field cron expressions on create/update.

Unknown `/api/*` paths return JSON `404 { error }`. Unsupported methods on **static** API paths return
`405 { error }` with an `Allow` header, and `OPTIONS` returns `204` + `Allow`; routes with dynamic
segments keep Next.js's default empty `405`.

## Verify deduplicated storage

`GET /api/backups/:id/verify` is read-only (allowed for `read_only` tokens)
and checks the backup's deduplicated destination without restoring it. It
returns `{ supported, reason?, destinationKind, readData, checkedAt,
expectedManifests, ignoredHistoryRuns, result }` where `result` is `null` when
unsupported (no dedup history and dedup off, or a Bro Space peer destination).
`result` carries `{ ok, readData, label, manifests: { count, references },
indexes: { count }, packs: { count, bytes, orphans }, chunks: { live, missing },
issues, errorCount, warningCount }`; each issue is `{ severity: "error" |
"warning", code, message, object?, count?, examples? }`. The quick check parses
every manifest (checking its SHA-256 against the run history when a live dedup
run exists under the destination base), decrypts/parses every index, checks
pack sizes and confirms every referenced chunk resolves. `?readData=1` also
reads every pack once and verifies its SHA-256 and every chunk blob. Errors
mean missing/corrupt live data or invalid metadata; orphan packs/indexes and
unreferenced packs are warnings. Verification never writes to the destination
(remote index/manifest caches may self-heal). Encrypted stores need the age
identities in the vault.

## Retention preview

`GET /api/backups/:id/retention-preview` is read-only, so `read_only` tokens may
call it. It lists the destination with the same code the cleanup pass uses and
returns `{ supported, destinationKind, mode, timeZone, items, keepCount,
deleteCount, truncated, warnings, policy }`. `items` are newest first, capped at
2000 (`truncated: true`; the totals stay exact); each entry is
`{ name, date, keep, reasons }`, where `date` is the version's calendar day
(`YYYY-MM-DD`) or the file's modification time, and `reasons` names the rule
that keeps it (`newest`, `daily 2026-12-10`, `weekly 2026-W49`,
`monthly 2026-12`, `within newest N`, `just written`). Local, SSH, S3 and Bro
Space destinations are supported; an endpoint that is not configured answers
`{ supported: false, reason }`.

Query parameters overlay unsaved form values on the stored policy:
`enableVersioning`, `versionsToKeep`, `versionRetentionMode`, `gfsKeepDaily`,
`gfsKeepWeekly`, `gfsKeepMonthly`, `enableFileRetention`, `retentionMaxAge`,
`retentionMaxAgeUnit`, `retentionMinKeep`. They are validated with the same Zod
rules as create/update (400 with `details` on failure). The preview deletes
nothing and writes no history.

`POST /api/history/:id/cancel` stops a run that is active in **this process** (404 when the row is not
running here — e.g. after a restart or from another instance — and 409 when it already finished). The run
ends failed with `Cancelled by user`, no failure webhook fires, and a linked copy of a cancelled parent does
not run. Runs also stop on their own when the backup's optional `runTimeoutMinutes` (1–10080) is exceeded;
that failure *does* fire the failure webhook.

Restore attempts are recorded. `POST /api/history/:id/restore` validates synchronously (confirm,
permissions, normalized target, retarget preflight, DB/volume names, and a `409` when a restore of
that run/config is already active or a backup is running) and, by default, starts an asynchronous
job: it answers `202 { restoreId, status: "running" }`. Pass `?wait=1` (or `wait: true` in the body)
to await the job and get the previous synchronous response (`200 { success, ..., log, restoreId }`,
or the usual error/202 recall responses). A synchronous wait request is still cancellable.

`GET /api/restores?configId=&historyId=&limit=` lists attempts newest first without the log.
`GET /api/restores/:id` returns one attempt including its capped `logOutput`; while it is `running`
with a live buffer, `logOutput` is the live text and `liveLog: true` (plus `livePhase`). If a Bro
Space recall is still pending, the placeholder row is dropped and the detail endpoint returns `200`
with the remembered waiting result (`status: "waiting"`, `recallId`, `message`; kept in memory for
1 hour). `POST /api/restores/:id/cancel` aborts a job active in this process (`200 { cancelled: true }`;
`404` when it is not active here and `409` when it already finished); the row ends `failed` with
`Cancelled by user` and its log warns that the target may be partially modified.

`GET /api/events` is an SSE stream of `backup.started|finished`, `restore.started|finished` and
throttled `run.progress` events (`{ kind: "backup"|"restore", id, configId, phase?, logAppend?, at }`;
at most one per second per run and ≤16 KiB of new log per event). While a backup is `running`,
`GET /api/history/:id` similarly serves its live `logOutput` with `liveLog: true` and `livePhase`.

MCP `restore_history` stays synchronous by default and accepts `wait: false` to return
`{ restoreId, status: "running" }`; `cancel_restore` (same permission gate as `cancel_run`) cancels a
running restore.

History rows (`GET /api/history`, `GET /api/history/:id` and the MCP history tools) include the retry
lifecycle of failed scheduled runs: `retryState` (`pending` / `scheduled` / `recovered` / `exhausted`
or null), `retryAt` (ISO timestamp when the scheduled retry is due, or null) and
`recoveredByHistoryId` (the successful run that recovered the failed attempt, or null). The row's
`status` remains `failed` throughout; scheduling retries defers the failure webhook until the chain
exhausts or the error is non-retryable.

## Audit log

`GET /api/audit` lists audit trail entries newest first. It is **browser-session only** — a Bearer API token (including `read_only`) gets `403`. Query parameters: `cursor` (opaque cursor from the previous page), `limit` 1–200 (default 50), and optional exact filters `action` and `tokenId`. Response: `{ entries, nextCursor, actions }`, where each entry is `{ id, tokenId, tokenName, action, detail, ok, createdAt }`, `nextCursor` is `null` on the last page, and `actions` is the distinct action list for filtering. Pagination orders by `(createdAt desc, id desc)`. Entries older than 180 days are pruned by the maintenance janitor.

## Deduplicated storage

Backup configs carry a boolean `enableDedup` in create/update bodies and
`GET /api/backups` / `GET /api/backups/:id` responses. When a create body omits
it, it defaults to `true` except for a folder (`path`) landing on a local or SSH
destination (the hard-linked mirror stays), `lazybackup_instance` sources,
linked copies, and destination paths the dedup rules would reject; MCP
`update_backup` keeps the stored value when omitted.
It works for local, SSH, S3 and Bro Space destinations; setting it for a
`lazybackup_instance` source is rejected with `400` (and fails validation with
a `config-dedup` check). Linked copies have their own `enableDedup`
(destination setting). `PUT /api/backups/:id` treats it like any other merged
field (`null` resets to `false`).

With dedup on, the run's `artifactPath` (history) is a
`<archive>.chunks.json` manifest — local path, `s3://bucket/key`, an SSH path,
or `peer://<peerId>/<manifestKey>` — and chunks live in packs plus per-pack
indexes under `<destination base>/.lazybackup-chunks/`. Restore and
`GET /api/history/:id/download` are transparent for local/SSH/S3: they
materialize the original `.tar.gz` / `.sql.gz` / `.sqlite.gz` from the chunks
(a download of an encrypted backup returns `<archive>.age`). For Bro Space a
run is delivered only once every tracked pack, index and manifest object is
ACKed (pending runs show `mailboxPending`), and restore from a peer is not
implemented yet. The `artifactSha256` in history is the SHA-256 of the
manifest bytes. Linked copies treat a manifest as an archive and can dedup on
their own destination. Format, manifest fields, GC and the manual recovery
recipe are documented in [Deduplicated storage](./dedup.md).

## Backup command hooks

`backup_configs` carries three optional shell-command fields, each newline-separated:

- `preBackupCommands` runs before the transfer. A non-zero exit fails the run before anything lands.
- `postBackupCommands` runs on the same host once the artifact landed and retention finished, before the success row is written. A failing command is logged as `Post-backup command failed (exit N): …` and the run stays **successful** (the data is already safe). Bounded by a 5 min budget.
- `onFailureCommands` runs when the run fails. It is skipped for an operator cancel (`Cancelled by user`) but runs when the time limit fired, is bounded by a 60 s budget, and only adds output to the failed log.

Commands are exported as `LB_BACKUP_ID`, `LB_BACKUP_NAME`, `LB_HISTORY_ID`, `LB_STATUS` (`success`/`failed`), `LB_ARTIFACT` and `LB_ERROR` (one line, max 500 chars; empty on success). S3, Git and `lazybackup_instance` sources skip all three (no shell host / never run code against the packed data), and linked copies never run them. Setting or changing a non-empty value requires a token with `remote_exec`; clearing and leaving it unchanged do not. `GET /api/settings/export` includes the command text as-is.

## CSRF and request rules

Cookie-authenticated mutations are same-origin only. The server rejects `POST`/`PUT`/`PATCH`/`DELETE` when the browser says `Sec-Fetch-Site` is cross-site/same-site, or (without that header) when an `Origin` host does not match the host the instance is served on (`AUTH_PUBLIC_URL`, then `X-Forwarded-Host` when `AUTH_TRUST_PROXY=true`, then `Host`). Bearer API tokens are exempt because they are not ambient credentials. API mutations that carry a body must use `Content-Type: application/json` (bodyless calls such as `POST /api/backups/:id/run` are unaffected).

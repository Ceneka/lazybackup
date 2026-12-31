# HTTP API

## Quick start

1. Lock the instance (app password or a passkey). Tokens cannot be minted on an unprotected instance.
2. Open **Settings → API & MCP**, create a token with the permissions you need and copy it once (creating a token needs fresh step-up). For a read-only agent use `read_only`; for shell commands or retargeted restores use `remote_exec`.
3. Export the base URL and token:

```bash
export LB_URL=http://localhost:3000
export LB_TOKEN=lb_…
# only for the server→local example below:
export LB_SERVER_ID=srv_…
```

4. List backups:

```bash
curl -sS "$LB_URL/api/backups" -H "Authorization: Bearer $LB_TOKEN"
```

5. Create a backup. This server→local example needs an SSH server with key auth (`LB_SERVER_ID`, see the [API reference](./api-reference.md) or Connections in the UI) and a destination under `BACKUP_STORAGE_PATH` (default `/backups`). Swap in `sourceKind: "local"` with `destinationKind: "s3"` + `destinationS3ProfileId` for a local→S3 backup.

```bash
curl -sS -X POST "$LB_URL/api/backups" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "NAS app data",
    "sourceKind": "server",
    "serverId": "'"$LB_SERVER_ID"'",
    "sourceType": "path",
    "sourcePath": "/srv/app/data",
    "destinationKind": "local",
    "destinationPath": "/backups/nas/app-data",
    "schedule": "0 2 * * *"
  }'
```

The response is the created config; copy its `id` into `CFG_ID`.

6. Run it now and keep the returned `historyId`:

```bash
curl -sS -X POST "$LB_URL/api/backups/$CFG_ID/run" \
  -H "Authorization: Bearer $LB_TOKEN"
# {"success":true,"message":"Backup started successfully","historyId":"…"}
```

7. Poll history until `status` is `success` or `failed`:

```bash
curl -sS "$LB_URL/api/history/$HISTORY_ID" -H "Authorization: Bearer $LB_TOKEN"
# or list recent runs of the config:
curl -sS "$LB_URL/api/history?configId=$CFG_ID&limit=5" -H "Authorization: Bearer $LB_TOKEN"
```

8. Restore it. The restore endpoint requires an explicit `confirm: true`; by default it starts an async job and returns `202 { "restoreId": "…", "status": "running" }`. Poll `GET /api/restores/$RESTORE_ID` until it finishes. Omitting target fields restores in place; changing the target path/database/volume/host needs `allowRetarget: true` plus a `remote_exec` token.

```bash
curl -sS -X POST "$LB_URL/api/history/$HISTORY_ID/restore" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true}'
```

## Authentication and access levels

A token is sent as `Authorization: Bearer lb_…`; browser sessions use the `lb_session` cookie. Every operation in [api-reference.md](./api-reference.md) lists its access level:

| Access | Who may call it | Notes |
|--------|-----------------|-------|
| `public` | Anyone | Health, auth status/login/setup/passkey login, peer pairing invite completion. |
| `read` | Session, write token, `read_only` token | GETs plus the `read_only` exceptions: `POST /api/backups/{id}/validate`, quick `POST /api/backups/{id}/verify`, stored-endpoint tests (`/api/servers/{id}/test`, `/api/s3-profiles/{id}/test`, `GET /api/git-repos/{id}/test`), `GET /api/backups/{id}/retention-preview`, `GET /api/openapi.json`. Deep verification (`readData: true`) and `POST /api/backups/{id}/repair` are 403 for `read_only`. |
| `write` | Session or token without `read_only` | Mutations. `read_only` tokens get 403. |
| `remote_exec` | Session or token with `remote_exec` | `POST /api/servers/{id}/exec`. Lifecycle commands, local sources outside `BACKUP_STORAGE_PATH`, retargeted restores, `restoreTestImage` changes on backups and setting `allowPrivateEndpoint` on an S3 profile (or ad-hoc S3 test) also require `remote_exec`. |
| `authorize_keys` | Session or token with `authorize_keys` or `remote_exec` | `POST`/`DELETE /api/servers/{id}/authorize-key`; can be combined with `read_only`. |
| `session` | Browser session cookie only | Auth/passkeys, API tokens, encryption vault, audit log, Bro Space admin, recovery, config export, webhook/success-ping tests, version check. Bearer tokens are refused (401/403). |
| `peer` | Bro Space peer token `lbpeer_…` | `/api/peers/store*` and `/api/peers/agent/*`; authenticated inside the route. |

Token permissions (Settings → API & MCP): no permission is a plain write token; `read_only` omits mutating MCP tools and blocks non-GET requests except the read exceptions above, and also blocks `GET /api/history/{id}/download` and `/files*` (403 — contents are data); `remote_exec` allows shell and the conditional backup/restore settings above and implies `authorize_keys`; `authorize_keys` allows adding/removing the caller's own OpenSSH public key on a server. `read_only` cannot be combined with `remote_exec`. All Bearer/MCP audit-relevant actions are logged (no secrets).

The Streamable HTTP MCP endpoint is `/mcp` (same Bearer token; `GET`/`POST`/`DELETE`), not an operation in the REST registry. Its tools, permissions and setup live in [mcp.md](./mcp.md).

## Errors

Errors are JSON `{ "error": "message" }`; validation errors include `details` (a list of field issues with `path` and `message`):

```json
{ "error": "Validation error", "details": [{ "path": ["schedule"], "message": "Invalid cron expression — use 5 fields (minute hour day month weekday)" }] }
```

Status codes: `400` validation/bad request, `401` unauthenticated, `403` token permission/read-only/CSRF refused, `404` not found, `409` conflict (already running, destination in use, etc.), `413` body too large (peer routes), `415` non-JSON body on a JSON mutation, `429` rate limited (`Retry-After`), `500` server error, `502` upstream/SSH/webhook failure, `503` feature unavailable in this runtime. Unknown `/api/*` paths return JSON `404`; unsupported methods on static API paths return `405` with `Allow` (`OPTIONS` returns `204` + `Allow`).

## Partial updates

`PUT` on `/api/backups/{id}`, `/api/servers/{id}`, `/api/s3-profiles/{id}` and `/api/git-repos/{id}` is a **merge**: an omitted key keeps the stored value, `null` clears (where the field is nullable), and a value sets it. Blank secrets keep the stored secret (`password`/`privateKey` on servers, `secretAccessKey` on S3 profiles, `dbPassword`/`instanceBackupPassphrase` on backups, key material on SSH keys); explicit `null` clears key references. `copyOfConfigId` on a backup is immutable. `POST` still validates the full create shape.

## Reference

- [HTTP API reference](./api-reference.md) — every REST operation with parameters, request fields, curl examples and responses (generated from the operation registry).
- `GET /api/openapi.json` — the same contract as an OpenAPI 3.1 document (allowed for `read_only` tokens).
- [MCP and API tokens](./mcp.md) — MCP clients, tools and token management.
- [Selective restore](./selective-restore.md), [Bro Space](./bro-space.md), [Deduplicated storage](./dedup.md).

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

## Verify and repair deduplicated storage

Verification and repair run as background jobs (`kind` `verify` or `repair`,
status `running` / `waiting` / `ok` / `problems` / `failed`). Quick checks
verify manifests (including SHA-256 against the run history when a live dedup
run exists under the destination base), decrypt and parse every index, check
pack sizes and confirm every referenced chunk resolves; they also re-read
packs previously reported damaged. Deep checks (`readData: true`) additionally
read every pack once, verify `sha256(pack bytes) == packId` and decode every
chunk blob (unencrypted: plaintext SHA-256 id; encrypted: age AEAD + gzip).
Issues are `{ severity: "error" | "warning", code, message, object?, count?,
examples? }`; missing/corrupt live data is an error, orphan packs/indexes and
unreferenced packs are warnings. Verification never writes to the destination
(remote index/manifest caches may self-heal). Encrypted stores need the age
identities in the vault.

- `GET /api/backups/:id/verify` — read-only summary (allowed for `read_only`
  tokens): `{ runs, running, lastOk, lastDeepOk }`. `runs` are the newest 20
  verify/repair rows without logs or full damage lists; `running` is the live
  or `waiting` check snapshot with progress/phase when one exists.
- `POST /api/backups/:id/verify` — body `{ readData?: boolean, wait?:
  boolean }`. Starts a job and returns `202 { verifyId, status: "running" }`,
  or waits and returns the finished run row with `wait: true`. Missing backup
  → 404; unsupported destination/config → 400; another verify/repair job of
  that configuration or a running backup of it → 409. Quick checks are allowed
  for `read_only` tokens; `readData: true` (deep) is refused with 403 for them.
- `POST /api/backups/:id/repair` — body `{ confirm: true }`; returns `202
  { verifyId }` for the repair job. Missing `confirm: true` → 400; no finished
  verification, no repairable damage, or a running backup, restore, linked
  copy or other verify/repair job of that configuration → 409; `read_only`
  tokens → 403. Requires write access and writes an audit entry (`repair_backup`).
  Repair re-checks candidate packs, salvages healthy chunks into new packs and
  deletes damaged indexes (packs stay for GC); peer repair re-uploads good
  catalog indexes/manifests, drops damaged packs on the friend and only forgets
  missing packs locally. The repair
  run's result is `{ repair, verify }` where `verify` is the follow-up quick
  check.
- `GET /api/verifications/:id` — one run including its capped `logOutput` and
  parsed `result`; while running it returns the live log (`liveLog: true`,
  `livePhase`) and progress. `POST /api/verifications/:id/cancel` stops a run
  active in this process (`200 { cancelled: true }`; waiting mailbox checks are
  cancelled atomically). `404` when not active here/not found, `409` when
  already finished.

A verify result is `{ destinationKind, checkedAt, expectedManifests,
ignoredHistoryRuns, ok, readData, label, manifests: { count, references },
indexes: { count }, packs: { count, bytes, orphans }, chunks: { live,
missing }, issues, errorCount, warningCount, damage }`, where `damage` is
`{ packs, indexes, truncated, manifests: [{ relPath, missingChunks,
damagedChunks }] }`. `triggeredBy` is `session`, `mcp`, an API token name,
`schedule` or `after-run`. History rows expose `artifactDamage`
(`{ missingChunks, damagedChunks, verifyRunId, detectedAt }` or null; null once
the artifact is removed).

**Bro Space peers** are supported. Metadata is checked from the sender catalog;
the friend's app inspects its own disk (existence/size always, SHA-256 for deep
checks or known-damaged packs), so a deep check transfers no backup data.
Mailbox peers leave the run `waiting` until the friend syncs (it survives
restarts and expires after 7 days as failed without a webhook); direct peers
answer during the request (`POST /api/peers/store/check`). A mailbox peer must
announce the `object-check` feature in its ping (`POST /api/peers/agent/ping`),
otherwise the check fails with a clear update message. The friend computes the
hash: this detects disk failures and lost objects, not a lying friend or app;
only a restore proves the data.

## Restore tests

Restore tests reuse `verify_runs` with `kind: "restore_test"` and status
`running | ok | failed | unavailable` (plus the usual `logOutput`, live
`progress`/`livePhase` while running, `triggeredBy`, cancel and
`GET /api/verifications/:id`). `unavailable` means the test could not run or
was disrupted by the environment (no Docker, missing image/extension, container
start/readiness/OOM failure, not enough Docker or temp space, the 2-hour
timeout, unsupported Bro peer, or a backup changing the artifact during the
test) and is not a damaged-backup result; only real load failures are `failed`.
The run's result payload is
`{ kind: "restore_test", ok, status, checkedAt, historyId, sourceType, summary,
durationMs, engine?, image?, host?, cancelled?, unavailableReason?, details }`.

- `GET /api/backups/:id/restore-test` — read-only (allowed for `read_only`
  tokens): `{ runs, running, lastSuccess, lastFinished }`; `runs` are the
  newest 20 restore-test rows without logs.
- `POST /api/backups/:id/restore-test` — body `{ historyId?: string, wait?:
  boolean }`; tests the latest successful run with a live artifact by default.
  Returns `202 { verifyId, status: "running" }` or waits with `wait: true`.
  `read_only` tokens → 403; `lazybackup_instance` → 400; no successful run →
  400; another verify/repair/restore-test of the config or a repair in progress
  → 409. A running backup does not block the test (it tests the previous
  artifact; retention/GC of a backup run is skipped while the test is active and
  applied by the next run), and a running test never blocks a backup.
- POSTs that set/change a non-empty `restoreTestImage` through a Bearer token
  require `remote_exec`; clearing it does not. `restoreTestIntervalDays`
  (`null`/0 off, 1–365) opts a backup into the scheduled job (at most one
  restore test running globally; only `ok` satisfies the interval and
  `unavailable`/`failed` retry after the 24 h attempt gap). Peer destinations
  cannot be scheduled (400 with a validation issue on `restoreTestIntervalDays`,
  including partial PUTs).

## Retention preview

`GET /api/backups/:id/retention-preview` is read-only, so `read_only` tokens may
call it. It lists the destination with the same code the cleanup pass uses and
returns `{ supported, destinationKind, mode, timeZone, items, keepCount,
deleteCount, truncated, warnings, policy }`. `items` are newest first, capped at
2000 (`truncated: true`; the totals stay exact); each entry is
`{ name, date, keep, reasons }`, where `date` is the version's calendar day
(`YYYY-MM-DD`) or the file's modification time, and `reasons` names the rule
that keeps it (`newest`, `daily 2026-12-10`, `weekly 2026-W49`,
`monthly 2026-12`, `within newest N`, `just written`, `run in progress`,
`still at the source` for a file the source still has). A folder left by a
failed or interrupted run is never kept: `keep: false` with the reason
`incomplete: left by a failed or interrupted run`. Local, SSH, S3 and Bro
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

Database restores (Postgres/MySQL/MariaDB) accept `databaseTarget: { client?, container?, host?, port?, user?, password? }`
to restore with another connection on the target (omitted fields use the run's settings; an empty/omitted
password uses the saved one; changing host/client/container/user is a retarget) and `createDatabase: true`
to create the target database if missing after the dump passed its checks (never dropped on failure; the
log says it was created). Both are rejected with `400` for other source types and SQLite. Roles and grants
are not in the dump. `target_summary` records the chosen host/port/user but never the password.
`POST /api/backups/database/test` with `connectionOnly: true` tests connectivity/credentials without
requiring the target database to exist (`postgres`/`template1` on Postgres, no database on MySQL/MariaDB).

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

## Browsing files and selective restore

`GET /api/history/:id/files?path=&search=&cursor=&limit=` lists a directory or
searches a successful **path** or **Docker volume** run. It returns
`{ status: "ready", entries: [{ name, path, type, size, mtime, mode, linkTarget? }], nextCursor, truncated? }`,
or `202 { status: "indexing", progress? }` while an archive index is built in
the background, or `202 { status: "waiting", recallId, message }` for a pending
Bro Space recall. `GET /api/history/:id/files/download?path=…` (repeat `path`)
returns one regular file as bytes or a folder/selection as a streaming
`tar.gz`; downloads are always plaintext even for encrypted backups. Add
`?check=1` to the download route to validate the selection (and resolve
`202 indexing|waiting` / JSON errors) without returning content: it answers
`200 { status: "ready", filename, contentType, contentLength }`. Both routes
return `403` for `read_only` tokens (names and contents are data).

`POST /api/history/:id/restore` accepts `includePaths: string[]` (1–1000
relative paths) for path and Docker volume runs: selected folders include
their contents, relative paths are preserved under the target, only selected
entries are overwritten and nothing else is deleted, missing paths fail before
the target is touched, and `target_summary.selectionCount` records the
selection size. See [Browse files and selective restore](./selective-restore.md).

History rows (`GET /api/history`, `GET /api/history/:id` and the MCP history tools) include the retry
lifecycle of failed scheduled runs: `retryState` (`pending` / `scheduled` / `recovered` / `exhausted`
or null), `retryAt` (ISO timestamp when the scheduled retry is due, or null) and
`recoveredByHistoryId` (the successful run that recovered the failed attempt, or null). The row's
`status` remains `failed` throughout; scheduling retries defers the failure webhook until the chain
exhausts or the error is non-retryable.

## Audit log

`GET /api/audit` lists audit trail entries newest first. It is **browser-session only** — a Bearer API token (including `read_only`) gets `403`. Query parameters: `cursor` (opaque cursor from the previous page), `limit` 1–200 (default 50), and optional exact filters `action` and `tokenId`. Response: `{ entries, nextCursor, actions }`, where each entry is `{ id, tokenId, tokenName, action, detail, ok, createdAt }`, `nextCursor` is `null` on the last page, and `actions` is the distinct action list for filtering. Pagination orders by `(createdAt desc, id desc)`. Entries older than 180 days are pruned by the maintenance janitor.

## Versioning defaults

New backups keep versions by default. On create, an omitted `enableVersioning`
becomes `true`, except `false` when the caller asks for an exact mirror
(`deleteExtraneous: true`) or age-based file retention
(`enableFileRetention: true`); Bro Space peer destinations default to `true`.
An explicit value always wins (an explicit `false` is accepted, also for peer
destinations). Omitted `versionsToKeep` defaults to `7`. `PUT`/`update_backup`
keep the stored values when fields are omitted, so existing backups do not
change, and `GET /api/backups/:id/retention-preview` keeps its stored-value
defaults for omitted preview parameters.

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
ACKed (pending runs show `mailboxPending`), and restores recall whole packs
from the peer when they are not ready (see [Bro Space](./bro-space.md)). The
`artifactSha256` in history is the SHA-256 of the manifest bytes. Linked copies
treat a manifest as an archive and can dedup on their own destination. Verify
and repair work on local, SSH, S3 and Bro Space destinations. Format, manifest
fields, GC and the manual recovery recipe are documented in [Deduplicated
storage](./dedup.md).

## Backup command hooks

`backup_configs` carries three optional shell-command fields, each newline-separated:

- `preBackupCommands` runs before the transfer. A non-zero exit fails the run before anything lands.
- `postBackupCommands` runs on the same host once the artifact landed and retention finished, before the success row is written. A failing command is logged as `Post-backup command failed (exit N): …` and the run stays **successful** (the data is already safe). Bounded by a 5 min budget.
- `onFailureCommands` runs when the run fails or hits its time limit, bounded by a 60 s budget. On an operator cancel (`Cancelled by user`) it runs only when the run had already started its pre-backup commands, with `LB_STATUS=cancelled` (a fresh shell/SSH session, not the aborted run's signal); if pre-backup commands never started, or there are none, it is skipped. It only adds output to the failed log.
- `stopContainers` (path or Docker volume backups from this host or a server; array of container names, max 200) and `stopVolumeContainers` (Docker volumes only: every running container using the volume) stop those containers after pre-backup commands and before the source is read, then start them again (reverse order, newest started first stopped) as soon as the source was read, before retention and post-backup commands — also on failure, cancel or time limit. Only running, non-paused containers are touched; a missing configured name fails the run, and AutoRemove containers and the LazyBackup container itself are refused before anything stops. A start failure retries 3 times: the success stays with a `WARNING: Containers not started on …` line, the failure appends it to its error, and the failure webhook sends `backup.containers_not_started` (with `host` and `containers`). The stopped container ids/names are saved in `backup_history.stopped_containers` before stopping and cleared once started again; startup starts leftovers again in the background. Setting/changing either field or moving such a backup to another source host needs a `remote_exec` token.

Commands are exported as `LB_BACKUP_ID`, `LB_BACKUP_NAME`, `LB_HISTORY_ID`, `LB_STATUS` (`success`/`failed`/`cancelled`), `LB_ARTIFACT` and `LB_ERROR` (one line, max 500 chars; empty on success or cancel). S3, Git and `lazybackup_instance` sources skip all three (no shell host / never run code against the packed data), and linked copies never run them. Setting or changing a non-empty value requires a token with `remote_exec`; clearing and leaving it unchanged do not. `GET /api/settings/export` includes the command text as-is.

## CSRF and request rules

Cookie-authenticated mutations are same-origin only. The server rejects `POST`/`PUT`/`PATCH`/`DELETE` when the browser says `Sec-Fetch-Site` is cross-site/same-site, or (without that header) when an `Origin` host does not match the host the instance is served on (`AUTH_PUBLIC_URL`, then `X-Forwarded-Host` when `AUTH_TRUST_PROXY=true`, then `Host`). Bearer API tokens are exempt because they are not ambient credentials. API mutations that carry a body must use `Content-Type: application/json` (bodyless calls such as `POST /api/backups/:id/run` are unaffected).

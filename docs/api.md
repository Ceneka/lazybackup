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

Restore attempts are recorded. `POST /api/history/:id/restore` (and MCP `restore_history`) returns a
`restoreId`; `GET /api/restores?configId=&historyId=&limit=` lists attempts newest first without the
log, and `GET /api/restores/:id` returns one attempt including its capped `logOutput`.

## CSRF and request rules

Cookie-authenticated mutations are same-origin only. The server rejects `POST`/`PUT`/`PATCH`/`DELETE` when the browser says `Sec-Fetch-Site` is cross-site/same-site, or (without that header) when an `Origin` host does not match the host the instance is served on (`AUTH_PUBLIC_URL`, then `X-Forwarded-Host` when `AUTH_TRUST_PROXY=true`, then `Host`). Bearer API tokens are exempt because they are not ambient credentials. API mutations that carry a body must use `Content-Type: application/json` (bodyless calls such as `POST /api/backups/:id/run` are unaffected).

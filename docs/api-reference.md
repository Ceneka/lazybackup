<!-- GENERATED FILE — do not edit. Run `bun run docs:api` after changing the operation registry or request schemas. -->

# HTTP API reference

Generated from the typed operation registry. The machine-readable document is served at [`/api/openapi.json`](/api/openapi.json); see [api.md](./api.md) for the quick start, token permissions and conventions.

Curl examples assume `export LB_URL=http://localhost:3000` plus `LB_TOKEN` (API token from Settings → API & MCP), `LB_SESSION` (browser session cookie) or `LB_PEER_TOKEN` (Bro Space peer token, `lbpeer_…`) as needed. The MCP endpoint `/mcp` is documented in [mcp.md](./mcp.md).

## Endpoint summary

### Auth

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `POST` | `/api/auth/login` | public | — |
| `POST` | `/api/auth/logout` | session | — |
| `POST` | `/api/auth/password` | session | — |
| `POST` | `/api/auth/setup` | public | — |
| `GET` | `/api/auth/status` | public | — |
| `GET` | `/api/auth/webauthn/credentials` | session | — |
| `DELETE` | `/api/auth/webauthn/credentials` | session | — |
| `GET` | `/api/auth/webauthn/login` | public | — |
| `POST` | `/api/auth/webauthn/login` | public | — |
| `GET` | `/api/auth/webauthn/register` | session | — |
| `POST` | `/api/auth/webauthn/register` | session | — |
| `GET` | `/api/auth/webauthn/step-up` | session | — |
| `POST` | `/api/auth/webauthn/step-up` | session | — |

### API tokens

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/api-tokens` | session | — |
| `POST` | `/api/api-tokens` | session | — |
| `DELETE` | `/api/api-tokens/{id}` | session | — |

### Audit

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/audit` | session | — |

### Encryption

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/encryption` | session | — |
| `POST` | `/api/encryption` | session | — |

### Recovery

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/recovery` | session | — |
| `POST` | `/api/recovery` | session | — |
| `POST` | `/api/recovery/upload` | session | — |

### Backups

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/backups` | read | `list_backups` |
| `POST` | `/api/backups` | write | `create_backup` |
| `POST` | `/api/backups/bulk` | write | `create_backups` |
| `POST` | `/api/backups/database/list` | write | `list_databases` |
| `POST` | `/api/backups/database/test` | write | `test_database` |
| `POST` | `/api/backups/start` | write | `run_backup` |
| `GET` | `/api/backups/storage-root` | read | `get_storage` |
| `GET` | `/api/backups/{id}` | read | `get_backup` |
| `PUT` | `/api/backups/{id}` | write | `update_backup` |
| `DELETE` | `/api/backups/{id}` | write | `delete_backup` |
| `GET` | `/api/backups/{id}/recovery-sheet` | session | — |
| `GET` | `/api/backups/{id}/retention-preview` | read | `preview_retention` |
| `POST` | `/api/backups/{id}/run` | write | `run_backup` |
| `GET` | `/api/backups/{id}/storage` | read | `get_backup_storage` |
| `GET` | `/api/backups/{id}/stored-runs` | read | `scan_stored_runs` |
| `POST` | `/api/backups/{id}/stored-runs/import` | write | `import_stored_runs` |
| `POST` | `/api/backups/{id}/toggle` | write | `toggle_backup` |
| `POST` | `/api/backups/{id}/validate` | read | `validate_backup` |

### Verification

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `POST` | `/api/backups/{id}/repair` | write | `repair_backup` |
| `GET` | `/api/backups/{id}/restore-test` | read | `list_restore_tests` |
| `POST` | `/api/backups/{id}/restore-test` | write | `test_restore` |
| `GET` | `/api/backups/{id}/verify` | read | `list_verifications` |
| `POST` | `/api/backups/{id}/verify` | read | `verify_backup` |
| `GET` | `/api/verifications/{id}` | read | `get_verification` |
| `POST` | `/api/verifications/{id}/cancel` | write | `cancel_verification` |

### History

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/history` | read | `list_history` |
| `GET` | `/api/history/stats` | read | `get_history_stats` |
| `GET` | `/api/history/{id}` | read | `get_history` |
| `DELETE` | `/api/history/{id}` | write | `delete_history` |
| `POST` | `/api/history/{id}/cancel` | write | `cancel_run` |
| `GET` | `/api/history/{id}/download` | write | — |
| `GET` | `/api/history/{id}/files` | write | `list_backup_files` |
| `GET` | `/api/history/{id}/files/download` | write | — |

### Restore

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `POST` | `/api/history/{id}/restore` | write | `restore_history` |
| `GET` | `/api/restores` | read | `list_restores` |
| `GET` | `/api/restores/{id}` | read | `get_restore` |
| `POST` | `/api/restores/{id}/cancel` | write | `cancel_restore` |

### Servers

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/servers` | read | `list_servers` |
| `POST` | `/api/servers` | write | `create_server` |
| `POST` | `/api/servers/test` | write | — |
| `GET` | `/api/servers/{id}` | read | `list_servers` |
| `PUT` | `/api/servers/{id}` | write | `update_server` |
| `DELETE` | `/api/servers/{id}` | write | `delete_server` |
| `POST` | `/api/servers/{id}/authorize-key` | authorize_keys | — |
| `DELETE` | `/api/servers/{id}/authorize-key` | authorize_keys | — |
| `POST` | `/api/servers/{id}/convert-to-key` | write | `convert_server_to_key` |
| `POST` | `/api/servers/{id}/exec` | remote_exec | `exec_command` |
| `GET` | `/api/servers/{id}/test` | read | `test_server` |
| `POST` | `/api/servers/{id}/test` | read | `test_server` |

### Docker

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/docker/containers` | read | `list_docker_containers` |
| `GET` | `/api/docker/containers/{name}/db-hints` | read | `get_container_db_hints` |
| `GET` | `/api/docker/volumes` | read | `list_docker_volumes` |
| `GET` | `/api/servers/{id}/docker/containers` | read | `list_docker_containers` |
| `GET` | `/api/servers/{id}/docker/containers/{name}/db-hints` | read | `get_container_db_hints` |
| `GET` | `/api/servers/{id}/docker/volumes` | read | `list_docker_volumes` |

### S3

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/s3-profiles` | read | `list_s3_profiles` |
| `POST` | `/api/s3-profiles` | write | `create_s3_profile` |
| `POST` | `/api/s3-profiles/test` | write | — |
| `GET` | `/api/s3-profiles/{id}` | read | `get_s3_profile` |
| `PUT` | `/api/s3-profiles/{id}` | write | `update_s3_profile` |
| `DELETE` | `/api/s3-profiles/{id}` | write | `delete_s3_profile` |
| `GET` | `/api/s3-profiles/{id}/test` | read | `test_s3_profile` |

### Git

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/git-repos` | read | `list_git_repos` |
| `POST` | `/api/git-repos` | write | `create_git_repo` |
| `POST` | `/api/git-repos/test` | write | — |
| `GET` | `/api/git-repos/{id}` | read | `get_git_repo` |
| `PUT` | `/api/git-repos/{id}` | write | `update_git_repo` |
| `DELETE` | `/api/git-repos/{id}` | write | `delete_git_repo` |
| `GET` | `/api/git-repos/{id}/test` | read | `test_git_repo` |

### SSH keys

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/ssh-keys` | read | `list_ssh_keys` |
| `POST` | `/api/ssh-keys` | write | — |
| `POST` | `/api/ssh-keys/generate` | write | `generate_ssh_key` |
| `GET` | `/api/ssh-keys/{id}` | read | `get_ssh_key` |
| `PUT` | `/api/ssh-keys/{id}` | write | — |
| `DELETE` | `/api/ssh-keys/{id}` | write | `delete_ssh_key` |
| `GET` | `/api/ssh-keys/{id}/install-command` | read | `get_ssh_key_install_command` |

### System

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/events` | read | — |
| `GET` | `/api/health` | public | — |
| `GET` | `/api/metrics` | read | — |
| `GET` | `/api/openapi.json` | read | — |
| `GET` | `/api/scheduler` | read | — |
| `POST` | `/api/scheduler/restart` | write | — |
| `POST` | `/api/scheduler/resume` | write | `resume_schedules` |
| `POST` | `/api/seed` | write | — |
| `GET` | `/api/version` | session | — |

### Status

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/status` | read | `get_status` |

### Dashboard

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/dashboard` | read | `get_dashboard` |
| `GET` | `/api/dashboard/storage` | read | `get_storage` |

### Settings

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/settings` | read | `get_settings` |
| `POST` | `/api/settings` | write | — |
| `DELETE` | `/api/settings` | write | — |
| `GET` | `/api/settings/channels` | read | `get_notification_channels` |
| `POST` | `/api/settings/channels` | write | — |
| `POST` | `/api/settings/channels/test` | write | — |
| `GET` | `/api/settings/channels/{id}` | read | — |
| `PUT` | `/api/settings/channels/{id}` | write | — |
| `DELETE` | `/api/settings/channels/{id}` | write | — |
| `POST` | `/api/settings/channels/{id}/test` | write | — |
| `GET` | `/api/settings/export` | session | — |
| `POST` | `/api/settings/maintenance` | write | `run_maintenance` |
| `POST` | `/api/settings/success-ping-test` | session | — |
| `POST` | `/api/settings/webhook-test` | session | — |

### Bro Space

| Method | Path | Access | MCP tool |
|--------|------|--------|----------|
| `GET` | `/api/peers` | session | — |
| `POST` | `/api/peers` | session | — |
| `GET` | `/api/peers/addresses` | session | — |
| `POST` | `/api/peers/agent/ack` | peer | — |
| `POST` | `/api/peers/agent/check` | peer | — |
| `POST` | `/api/peers/agent/disconnect` | peer | — |
| `POST` | `/api/peers/agent/inventory` | peer | — |
| `GET` | `/api/peers/agent/pending` | peer | — |
| `GET` | `/api/peers/agent/ping` | peer | — |
| `POST` | `/api/peers/agent/ping` | peer | — |
| `PUT` | `/api/peers/agent/recall/{id}` | peer | — |
| `GET` | `/api/peers/agent/work` | peer | — |
| `GET` | `/api/peers/inventory` | session | — |
| `POST` | `/api/peers/pair` | public | — |
| `POST` | `/api/peers/recall` | session | — |
| `GET` | `/api/peers/store` | peer | — |
| `PUT` | `/api/peers/store` | peer | — |
| `DELETE` | `/api/peers/store` | peer | — |
| `POST` | `/api/peers/store/check` | peer | — |
| `POST` | `/api/peers/store/delete` | peer | — |
| `GET` | `/api/peers/suggested-quota` | read | — |
| `GET` | `/api/peers/tailscale` | session | — |
| `POST` | `/api/peers/tailscale` | session | — |

## Operations

## Auth

### `POST /api/auth/login` — Sign in with the app password

Public. Verifies the password and sets the `lb_session` cookie. Rate limited per client.

**Access:** `public` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `password` | string | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"password":"correct horse battery staple"}'
```

**Responses**

- **200** — `{ ok: true }` with the session cookie
- **400** — Login not enabled, validation error or non-JSON body (415)
- **401** — Invalid password
- **415** — Content-Type must be application/json
- **429** — Too many attempts; `Retry-After` header

### `POST /api/auth/logout` — Sign out

Clears the session cookie for the current browser session.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/logout" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ ok: true }` and cleared `lb_session` cookie
- **401** — Unauthorized

### `POST /api/auth/password` — Set, change or remove the app password

Cookie session only. Changing the password bumps the session epoch; optionally revokes all API tokens. Removing the password requires a browser session and keeps the instance locked if passkeys remain.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `password` | string | yes |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `currentPassword` | string | yes |  |
| `password` | string | yes |  |
| `revokeApiTokens` | boolean | no |  |


**Option 3: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `currentPassword` | string | yes |  |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/password" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"action":"change","currentPassword":"old password","password":"new correct horse battery staple","revokeApiTokens":false}'
```

**Responses**

- **200** — `{ ok: true, authEnabled, revokedApiTokens? }`; refreshes the cookie
- **400** — Already set / not configured, weak password or validation error
- **401** — Unauthorized or wrong current password
- **415** — Content-Type must be application/json
- **429** — Too many attempts

### `POST /api/auth/setup` — First-run password setup or skip

Public. Only when no password or passkey is configured yet. Either sets the first app password (and signs in) or skips setup.

**Access:** `public` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `skip` | boolean | yes |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `password` | string | yes |  |
| `skip` | boolean | no |  |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/setup" \
  -H "Content-Type: application/json" \
  -d '{"password":"correct horse battery staple"}'
```

**Responses**

- **200** — `{ ok: true, skipped }`; sets the session cookie when a password was set
- **400** — Already configured, weak password or validation error
- **415** — Content-Type must be application/json
- **429** — Too many attempts

### `GET /api/auth/status` — Auth status

Public. Reports whether the instance is locked, whether the caller is authenticated, and which login methods exist.

**Access:** `public` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS "$LB_URL/api/auth/status"
```

**Responses**

- **200** — { authEnabled, authSetupCompleted, authenticated, hasPassword, hasPasskeys, passkeyCount, recoveryAvailable }

Example response (200):

```json
{
  "authEnabled": true,
  "authSetupCompleted": true,
  "authenticated": false,
  "hasPassword": true,
  "hasPasskeys": true,
  "passkeyCount": 1,
  "recoveryAvailable": false
}
```

### `GET /api/auth/webauthn/credentials` — List passkeys

Browser session only. Lists registered passkeys (metadata only).

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS "$LB_URL/api/auth/webauthn/credentials" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ passkeys }`
- **401** — Session required

### `DELETE /api/auth/webauthn/credentials` — Delete a passkey

Browser session only. Refuses to remove the last passkey while no password is set.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | query | string | yes | Passkey id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/auth/webauthn/credentials?id=<id>" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ ok: true }`
- **400** — Missing id or cannot remove the last passkey
- **401** — Session required
- **404** — Passkey not found

### `GET /api/auth/webauthn/login` — Passkey login options

Public. Returns WebAuthn authentication options.

**Access:** `public` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS "$LB_URL/api/auth/webauthn/login"
```

**Responses**

- **200** — WebAuthn request options
- **400** — Passkeys are not configured or options could not be built

### `POST /api/auth/webauthn/login` — Verify passkey login

Public. Verifies the WebAuthn assertion and sets the session cookie. Rate limited.

**Access:** `public` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `response` | any | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/webauthn/login" \
  -H "Content-Type: application/json" \
  -d '{"response":{}}'
```

**Responses**

- **200** — `{ ok: true }` with the session cookie
- **400** — Validation error
- **401** — Passkey verification failed
- **429** — Too many attempts

### `GET /api/auth/webauthn/register` — Passkey registration options

Browser session only (locked instance). Returns WebAuthn creation options.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS "$LB_URL/api/auth/webauthn/register" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — WebAuthn creation options
- **400** — Options could not be built
- **401** — Locked session required

### `POST /api/auth/webauthn/register` — Register a passkey

Browser session only. Needs fresh step-up proof (current password or `stepUpToken`).

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `response` | any | yes |  |
| `name` | string | no |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/webauthn/register" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"response":{}}'
```

**Responses**

- **201** — `{ passkey }`; refreshes the session cookie
- **400** — Validation error or registration failed
- **401** — Locked session required
- **429** — Too many attempts

### `GET /api/auth/webauthn/step-up` — Passkey step-up options

Browser session only. Returns WebAuthn options for a fresh step-up check.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Example**

```bash
curl -sS "$LB_URL/api/auth/webauthn/step-up" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — WebAuthn request options
- **400** — Options could not be built
- **401** — Session required

### `POST /api/auth/webauthn/step-up` — Verify passkey step-up

Browser session only. Verifies a passkey assertion and returns a short-lived `stepUpToken` for sensitive operations.

**Access:** `session` · **MCP:** none — Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `response` | any | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/auth/webauthn/step-up" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"response":{}}'
```

**Responses**

- **200** — `{ stepUpToken, expiresInSeconds }`
- **400** — Validation error
- **401** — Passkey verification failed
- **429** — Too many attempts

## API tokens

### `GET /api/api-tokens` — List API tokens

Browser session only. Never returns plaintext or token hashes.

**Access:** `session` · **MCP:** none — API tokens are managed in the browser session only; a token cannot mint or revoke tokens.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `includeRevoked` | query | string | no | Set to `1` to include revoked tokens |

**Example**

```bash
curl -sS "$LB_URL/api/api-tokens" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — Array of `{ id, name, tokenPrefix, permissions, createdAt, lastUsedAt, revokedAt }`
- **401** — Session required

### `POST /api/api-tokens` — Create an API token

Browser session only, locked instance, plus fresh step-up (current password or `stepUpToken`). The plaintext token is returned once.

**Access:** `session` · **MCP:** none — API tokens are managed in the browser session only; a token cannot mint or revoke tokens.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes | max 100 chars |
| `permissions` | string[] | no |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/api-tokens" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"name":"sync-agent","permissions":["read_only"],"currentPassword":"correct horse battery staple"}'
```

**Responses**

- **201** — `{ id, name, tokenPrefix, permissions, createdAt, lastUsedAt, revokedAt, token }` where `token` is the plaintext `lb_…` value
- **400** — Validation error, unknown permission or `read_only` + `remote_exec`
- **401** — Session required or step-up failed
- **403** — Instance is not locked or step-up refused
- **429** — Rate limited step-up

### `DELETE /api/api-tokens/{id}` — Revoke an API token

Browser session only. Revocation is immediate and permanent.

**Access:** `session` · **MCP:** none — API tokens are managed in the browser session only; a token cannot mint or revoke tokens.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/api-tokens/<id>" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — Revoked token row (public fields)
- **401** — Session required
- **404** — Token not found or already revoked

## Audit

### `GET /api/audit` — List audit log entries

Browser session only (Bearer tokens get 403). Newest first, cursor paginated over `(createdAt desc, id desc)`.

**Access:** `session` · **MCP:** none — The audit log is browser-session only; API tokens cannot read it.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `cursor` | query | string | no | Opaque cursor from the previous page |
| `limit` | query | integer | no | Page size (1–200, default 50) |
| `action` | query | string | no | Exact action filter |
| `tokenId` | query | string | no | Exact token id filter |

**Example**

```bash
curl -sS "$LB_URL/api/audit" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ entries: [{ id, tokenId, tokenName, action, detail, ok, createdAt }], nextCursor, actions }`
- **400** — Validation error or invalid cursor
- **401** — Session required
- **403** — Bearer API token refused

## Encryption

### `GET /api/encryption` — Encryption vault status

Browser session only. Lists age keys and recovery recipients (never private identities) and reports whether an export acknowledgement is needed.

**Access:** `session` · **MCP:** none — Age vault management needs a locked browser session with step-up.

**Example**

```bash
curl -sS "$LB_URL/api/encryption" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ configured, recipient, activeKeyId, keys, recoveryRecipients, needsExportAck, encryptionInUse }`
- **401** — Session required

### `POST /api/encryption` — Manage the age encryption vault

Browser session only. Discriminated by `action`; sensitive actions require fresh step-up proof. `deleteKey` and `clear` are refused with 409 while stored encrypted runs may need the key; `deleteKey` accepts `force: true` to delete it anyway.

**Access:** `session` · **MCP:** none — Age vault management needs a locked browser session with step-up.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `label` | string | no |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `identity` | string | yes | min 20 chars |
| `label` | string | no |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 3: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 4: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `passphrase` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 5: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |


**Option 6: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 7: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `status` | string | yes | enum: `retired`, `compromised` |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 8: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `label` | string | yes |  |


**Option 9: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `keyId` | string | yes |  |
| `force` | boolean | no |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 10: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `label` | string | no |  |
| `recipient` | string | yes | min 10 chars |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 11: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `id` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 12: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/encryption" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"action":"generate","label":"primary key"}'
```

**Responses**

- **200** — Action result (`reveal`/`exportPassphrase` return material; others return `{ key }` / `{ recipient }` / `{ ok: true }`)
- **201** — Created key or recovery recipient
- **400** — Validation error or invalid key material
- **401** — Session required or step-up failed
- **403** — Step-up refusal
- **404** — Key not found
- **409** — Stored encrypted runs may need the key: `{ error, backups: [{ configId, name, runs, latestRun }] }`
- **429** — Rate limited step-up

## Recovery

### `GET /api/recovery` — Recovery state

Browser session only. Shows whether this is a fresh instance, the paired friend, inventory candidates, any running/ready archive transfer (upload, S3, SSH or friend, with progress) and any staged restore.

**Access:** `session` · **MCP:** none — Disaster recovery is a browser-session flow (`/recover`).

**Example**

```bash
curl -sS "$LB_URL/api/recovery" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ fresh, hasBackupConfigs, peer, inventory, candidates, fetchJob, staged }` (`Cache-Control: no-store`); `fetchJob` includes `source`, `status` (`requesting|waiting|downloading|ready|failed`), `bytesDownloaded`, `totalBytes`, `encrypted` and `friendStatus`
- **400** — Recovery error
- **401** — Session required

### `POST /api/recovery` — Run a recovery action

Browser session only. Discriminated by `action`: import a recovery kit, request the friend inventory, fetch an instance archive from the friend, list archives in S3/SSH storage (`listS3`, `listSsh` with connection fields typed in memory and never saved), start a background download (`downloadS3`, `downloadSsh`), cancel the active transfer (`cancel`), discard a ready/failed archive (`discard`) or stage the ready archive for the next restart (`stage`; passphrase is required only for `.age` archives). Archive actions need a fresh install (no backup configs, at most one friend).

**Access:** `session` · **MCP:** none — Disaster recovery is a browser-session flow (`/recover`).

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `kit` | string | yes | max 20000 chars |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |


**Option 3: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `objectKey` | string | yes | max 2048 chars |


**Option 4: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `connection` | object | yes |  |


**Option 5: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `connection` | object | yes |  |


**Option 6: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `connection` | object | yes |  |
| `objectKey` | string | yes | max 2048 chars |
| `sizeBytes` | integer | no | 0–9007199254740991 |


**Option 7: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `connection` | object | yes |  |
| `objectKey` | string | yes | max 2048 chars |
| `sizeBytes` | integer | no | 0–9007199254740991 |


**Option 8: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |


**Option 9: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |


**Option 10: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `passphrase` | string | no | max 1024 chars |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/recovery" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"action":"string","kit":"string"}'
```

**Responses**

- **200** — Action result (no-store): `{ imported }`, `{ requested }`, `{ job }`, `{ candidates }`, `{ cancelled }`, `{ discarded }` or `{ staged }`
- **400** — Validation error or recovery error
- **401** — Session required
- **409** — Not a fresh install, or another transfer/stage is not available

### `POST /api/recovery/upload` — Upload an instance archive

Browser session only (excluded from the auth middleware so large bodies stream). Raw archive body in `POST ?name=<file>.tar.gz[.age]`, `Content-Type: application/octet-stream`, same-origin. Streams to the recovery temp dir after a free-space check, never buffered; creates the ready recovery job. Needs a fresh install. Refuses files that are not `.tar.gz` or `.tar.gz.age`.

**Access:** `session` · **MCP:** none — Disaster recovery is a browser-session flow (`/recover`).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `name` | query | string | yes | Archive file name (must end in `.tar.gz` or `.tar.gz.age`) |

**Body:** raw `application/octet-stream` (required)

**Example**

```bash
curl -sS -X POST "$LB_URL/api/recovery/upload?name=<name>" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @file.bin
```

**Responses**

- **200** — `{ job }` (the ready archive; no-store)
- **400** — Invalid name or empty/incomplete upload
- **401** — Session required
- **403** — Cross-site request blocked
- **409** — Not a fresh install, or another transfer is running
- **413** — Archive larger than announced
- **415** — Content-Type must be application/octet-stream
- **507** — Not enough free disk space on this host

## Backups

### `GET /api/backups` — List backup configurations

All From→To configs with endpoints, latest run, next scheduled run, overdue flag, validation result and linked copy summaries. Secrets are redacted. `overdue` is true when no run succeeded since the schedule expected one (2 h grace), or when the current run has been going for longer than the schedule interval plus 2 h and at least 24 h. A `running` `latestRun` also has `live`: the run is executing in this process now. `recentRuns` holds the last 30 runs, newest first, as `{ id, outcome, startTime }`; `outcome` is `success`, `warning` (stored, but the log holds something to look at), `failed`, `damaged` (a check found damaged stored data), `recovered` (failed, then a retry worked), `cancelled`, `running` or `waiting` (not yet received by the Bro Space friend).

**Access:** `read` · **MCP:** `list_backups`

**Example**

```bash
curl -sS "$LB_URL/api/backups" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Array of backup configs plus `scheduleLabel`, `timezone`, `nextRun`, `nextRunFormatted`, `latestRun`, `recentRuns`, `overdue`, `parentName`, `copies`, `lastValidation`
- **401** — Missing or invalid credentials

Example response (200):

```json
[
  {
    "id": "cfg_1",
    "name": "NAS app data",
    "sourceKind": "server",
    "serverId": "srv_1",
    "sourceType": "path",
    "sourcePath": "/srv/app/data",
    "destinationKind": "local",
    "destinationPath": "/backups/nas/app-data",
    "schedule": "0 2 * * *",
    "enabled": true,
    "enableEncryption": false,
    "enableDedup": false,
    "hasDbPassword": false,
    "hasInstanceBackupPassphrase": false,
    "scheduleLabel": "every day at 02:00",
    "nextRun": "2026-01-02T02:00:00.000Z",
    "latestRun": {
      "id": "hist_1",
      "status": "success",
      "startTime": "2026-01-01T02:00:00.000Z",
      "endTime": "2026-01-01T02:00:12.000Z"
    },
    "recentRuns": [
      {
        "id": "hist_1",
        "outcome": "success",
        "startTime": "2026-01-01T02:00:00.000Z"
      }
    ],
    "overdue": false,
    "copies": []
  }
]
```

### `POST /api/backups` — Create a backup configuration

From→To config: `sourceKind`/`destinationKind` are `local|server|s3|git` / `local|server|s3|peer`; `sourceType` is `path|docker_volume|database|lazybackup_instance|git_repo`. A linked copy passes `copyOfConfigId` and only destination/retention fields. `stopContainers` / `stopVolumeContainers` stop Docker containers while a local/server path or volume is copied and start them again afterwards. Token callers need `remote_exec` for lifecycle commands, container stops, a local source outside `BACKUP_STORAGE_PATH`, or a non-empty `restoreTestImage`.

**Access:** `write` · **MCP:** `create_backup`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes | Display name |
| `sourceKind` | string | no | Where the data is read from · enum: `local`, `server`, `s3`, `git` · default: `"server"` |
| `serverId` | string \| null | no | Source server id, when `sourceKind` is `server` |
| `sourceS3ProfileId` | string \| null | no | Source S3 profile id, when `sourceKind` is `s3` |
| `sourceGitRepoId` | string \| null | no | Git repository id, when `sourceKind` is `git` |
| `destinationKind` | string | no | Where the backup is stored; `peer` is Bro Space · enum: `local`, `server`, `s3`, `peer` · default: `"local"` |
| `destinationServerId` | string \| null | no | Destination server id, when `destinationKind` is `server` |
| `destinationS3ProfileId` | string \| null | no | Destination S3 profile id, when `destinationKind` is `s3` |
| `destinationPeerId` | string \| null | no | Bro Space peer id, when `destinationKind` is `peer` |
| `sourceType` | string | no | What is backed up; `s3` sources only support `path`, `lazybackup_instance` is local only · enum: `path`, `docker_volume`, `database`, `lazybackup_instance`, `git_repo` · default: `"path"` |
| `sourcePath` | string | no | Folder or file, S3 prefix, Docker volume name, database name, or SQLite file, depending on `sourceType` · default: `""` |
| `destinationPath` | string | yes | Folder or prefix; must not be used by another backup. Local paths must be under `BACKUP_STORAGE_PATH` |
| `schedule` | string | no | 5-field cron in the app timezone; required unless `copyOfConfigId` is set |
| `excludePatterns` | string \| null | no | rsync-style patterns, one per line; `path` sources only |
| `includePaths` | string \| null | no | Only these paths under the source folder, one per line (relative, literal names, max 200). Folder `path` backups from this host or a server only; not S3 |
| `preBackupCommands` | string \| null | no | Shell commands run on the source first; a failure stops the run. Tokens need `remote_exec` |
| `postBackupCommands` | string \| null | no | Shell commands run after a successful run; a failure is only logged. Tokens need `remote_exec` |
| `onFailureCommands` | string \| null | no | Shell commands run when a run fails or hits its time limit, and on a user cancel when pre-backup commands had started (`LB_STATUS=cancelled`). Tokens need `remote_exec` |
| `stopContainers` | string[] \| null | no | Container names stopped while a path or Docker volume backup is copied, then started again (max 200; local/server sources only). Tokens need `remote_exec` · default: `null` |
| `stopVolumeContainers` | boolean | no | Docker volumes only: stop every running container that uses the volume during the backup, then start those again. Tokens need `remote_exec` · default: `false` |
| `dbEngine` | string \| null | no | Database engine, when `sourceType` is `database` · enum: `postgres`, `mysql`, `mariadb`, `sqlite` |
| `dbClient` | string \| null | no | Use the dump tool on the host (`native`) or inside a container (`docker`). The official image has no pg_dump/mysqldump; prefer a server source with `docker` · enum: `native`, `docker` |
| `dbContainer` | string \| null | no | Container name, when `dbClient` is `docker`. In the UI, picking a container replaces connection fields you have not edited |
| `dbHost` | string \| null | no | Database host as seen by the dump tool |
| `dbPort` | integer \| null | no | Database port; empty uses the engine default · 1–65535 |
| `dbUser` | string \| null | no | Database user |
| `dbPassword` | string \| null | no | Database password; never returned. Blank on update keeps the stored one |
| `instanceBackupPassphrase` | string \| null | no | Passphrase for `lazybackup_instance` archives; required unless the destination is local. Never returned |
| `enabled` | boolean | no | Run on schedule · default: `true` |
| `enableEncryption` | boolean | no | Encrypt with the active age key before storing; always on for `peer` · default: `false` |
| `enableDedup` | boolean | no | Store only new chunks; a folder becomes an archive instead of a browsable copy. Omitted on create picks a default for the source and destination |
| `deleteExtraneous` | boolean | no | Delete files at the destination that are gone from the source; plain folder backups only. Has no effect with versioning. Older versions, dedup storage and archives in the same folder are kept. On create, true makes an omitted enableVersioning default to false · default: `false` |
| `preserveMetadata` | boolean | no | Keep hard links, ACLs, xattrs and numeric ids; plain folder backups between local and server only · default: `false` |
| `allowEmptySource` | boolean | no | Let a run with no source files continue. By default it fails, leaving the destination untouched, when an earlier run had files; folder, Docker volume and database backups, and linked copies · default: `false` |
| `bandwidthLimitKbps` | integer \| null | no | Transfer cap in KiB/s; null is unlimited · 1–10000000 |
| `runTimeoutMinutes` | integer \| null | no | Stop a run after this many minutes; null is no limit · 1–10080 |
| `restoreTestIntervalDays` | integer \| null | no | Days between automatic restore tests; null or 0 is off · 0–365 |
| `restoreTestImage` | string \| null | no | Docker image for database restore tests; null picks one. Tokens need `remote_exec` · max 512 chars |
| `successPingUrl` | string \| null | no | Optional extra success ping URL for this backup (same URL and tag rules as the global success ping); sent as well as the global one. Null/empty means none · max 2048 chars |
| `enableVersioning` | boolean | no | Keep each run in its own dated folder; cannot be combined with `enableFileRetention`. Omitted on create defaults to true, or false when `enableFileRetention` is true or `deleteExtraneous` is true (the latter has no effect for Bro Space). Explicit values win; update keeps the stored value when omitted |
| `versionsToKeep` | number \| null | no | Versions to keep in `count` mode; omitted on create defaults to 7 (update keeps the stored value) · default: `7` · 1–100 |
| `versionRetentionMode` | string | no | `count` keeps the newest N; `gfs` keeps the newest per day, week and month · enum: `count`, `gfs` · default: `"count"` |
| `gfsKeepDaily` | integer \| null | no | Daily versions to keep in `gfs` mode · default: `7` · 0–1000 |
| `gfsKeepWeekly` | integer \| null | no | Weekly versions to keep in `gfs` mode · default: `4` · 0–1000 |
| `gfsKeepMonthly` | integer \| null | no | Monthly versions to keep in `gfs` mode · default: `12` · 0–1000 |
| `enableFileRetention` | boolean | no | Delete files older than `retentionMaxAge`; a folder backup keeps files the source still has. On create, true makes an omitted `enableVersioning` default to false · default: `false` |
| `retentionMaxAge` | number \| null | no | Maximum file age, in `retentionMaxAgeUnit` · default: `30` · 1–3650 |
| `retentionMaxAgeUnit` | string \| null | no | Unit of `retentionMaxAge` · enum: `days`, `months` · default: `"days"` |
| `retentionMinKeep` | number \| null | no | Newest files always kept, whatever their age · default: `5` · 1–10000 |
| `copyOfConfigId` | string \| null | no | Create a linked copy of this backup: it stores the parent’s output in a second place after each run. Source and schedule are ignored; cannot be changed later |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"NAS app data","sourceKind":"server","serverId":"srv_1","sourceType":"path","sourcePath":"/srv/app/data","destinationKind":"local","destinationPath":"/backups/nas/app-data","schedule":"0 2 * * *"}'
```

**Responses**

- **201** — Created config (redacted) with endpoints and `lastValidation: null`
- **400** — Validation error, dangling references, missing transfer key or invalid local destination
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **409** — Destination already used by another backup (`conflictingBackup`)
- **500** — Failed to create backup configuration

### `POST /api/backups/bulk` — Create several backups from one template (volumes or databases)

Creates one ordinary backup config per selected Docker volume (`sourceType=docker_volume`) or database (`sourceType=database`, PostgreSQL/MySQL/MariaDB, not SQLite). 1–100 items. Each item runs the same validation, permission, transfer-key and destination-guard checks as POST /api/backups; all items are validated first and inserted in one transaction, or none. Names are `<template name> - <item>` (just the item when the template name is empty/default); destinations are `<template destination>/<safe slug of item>` with colliding slugs suffixed `-2`, `-3`, …; S3/peer/server destinations get normalized segments. Errors name the failing item. Each created backup is scheduled like a single create. Linked copies are refused.

**Access:** `write` · **MCP:** `create_backups`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `template` | object | yes |  |
| `items` | object[] | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/bulk" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":{"name":"Volumes","sourceKind":"server","serverId":"srv_1","sourceType":"docker_volume","sourcePath":"ignored-placeholder","destinationKind":"local","destinationPath":"/backups/nas/volumes","schedule":"0 2 * * *"},"items":[{"volumeName":"app_data"},{"volumeName":"uploads"}]}'
```

**Responses**

- **201** — `{ created: [...], count }` — the created configs (redacted) with endpoints and `lastValidation: null`
- **400** — Validation error (details name the item), dangling references, missing transfer key or invalid local destination
- **401** — Missing or invalid credentials
- **403** — Token lacks remote_exec for a lifecycle command, local source outside BACKUP_STORAGE_PATH or restore test image
- **409** — Destination already used by another backup (`conflictingBackup`)
- **500** — Failed to create backup configurations

### `POST /api/backups/database/list` — List databases on a server without saving

Ad-hoc database list via the native client or `docker exec`, with the same connection fields and validation rules as `POST /api/backups/database/test` (no database name needed; PostgreSQL connects to `postgres`, MySQL/MariaDB run `SHOW DATABASES`). Hides `template0`, `template1`, `information_schema`, `performance_schema`, `mysql` and `sys`; keeps `postgres` (usually empty). SQLite is rejected. Denied for `read_only` tokens. `useStoredPassword` / `backupId` work like the test route.

**Access:** `write` · **MCP:** `list_databases`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `sourceKind` | string | no | enum: `local`, `server` · default: `"local"` |
| `serverId` | string \| null | no |  |
| `dbEngine` | string | yes | enum: `postgres`, `mysql`, `mariadb`, `sqlite` |
| `dbClient` | string | yes | enum: `native`, `docker` |
| `dbContainer` | string \| null | no |  |
| `dbHost` | string \| null | no |  |
| `dbPort` | integer \| null | no | 1–65535 |
| `dbUser` | string | no |  |
| `dbPassword` | string \| null | no |  |
| `sourcePath` | string | yes |  |
| `useStoredPassword` | boolean | no |  |
| `backupId` | string | no |  |
| `connectionOnly` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/database/list" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sourceKind":"server","serverId":"srv_1","dbEngine":"postgres","dbClient":"docker","dbContainer":"postgres","dbHost":"127.0.0.1","dbPort":5432,"dbUser":"app","dbPassword":"secret"}'
```

**Responses**

- **200** — `{ databases: string[] }` (sorted, hidden system databases removed)
- **400** — Validation error, stored-password mismatch or list failed
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Server or backup (for stored password) not found
- **500** — Not in Node.js runtime

### `POST /api/backups/database/test` — Test a database connection without saving

Ad-hoc database probe via native client or `docker exec`. `useStoredPassword: true` reuses the password stored on `backupId` only against the same saved target. `connectionOnly: true` tests connectivity/credentials without selecting the target database (Postgres uses `postgres`/`template1`, MySQL/MariaDB select none), so a database that does not exist yet still passes. Denied for `read_only` tokens.

**Access:** `write` · **MCP:** `test_database`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `sourceKind` | string | no | enum: `local`, `server` · default: `"local"` |
| `serverId` | string \| null | no |  |
| `dbEngine` | string | yes | enum: `postgres`, `mysql`, `mariadb`, `sqlite` |
| `dbClient` | string | yes | enum: `native`, `docker` |
| `dbContainer` | string \| null | no |  |
| `dbHost` | string \| null | no |  |
| `dbPort` | integer \| null | no | 1–65535 |
| `dbUser` | string | no |  |
| `dbPassword` | string \| null | no |  |
| `sourcePath` | string | yes |  |
| `useStoredPassword` | boolean | no |  |
| `backupId` | string | no |  |
| `connectionOnly` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/database/test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sourceKind":"server","serverId":"srv_1","dbEngine":"postgres","dbClient":"docker","dbContainer":"postgres","dbHost":"127.0.0.1","dbPort":5432,"dbUser":"app","dbPassword":"secret","sourcePath":"appdb"}'
```

**Responses**

- **200** — `{ success: true, result }` (stdout of the probe)
- **400** — Validation error, stored-password mismatch or connection failed
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Server or backup (for stored password) not found
- **500** — Not in Node.js runtime

### `POST /api/backups/start` — Start a backup by configId (legacy)

Starts a run by config id in the body and answers 201. Prefer `POST /api/backups/{id}/run`. Malformed JSON is 400; a missing/unknown `configId` is 404.

**Access:** `write` · **MCP:** `run_backup`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `configId` | string | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/start" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"configId":"cfg_1"}'
```

**Responses**

- **201** — `{ message: "Backup started successfully", historyId }`
- **400** — Invalid JSON body or linked copy cannot start
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Backup configuration not found
- **409** — Already running / restore active (`historyId` included)
- **500** — Failed to start backup

### `GET /api/backups/storage-root` — Local storage root, allowed local paths and container info

Effective `BACKUP_STORAGE_PATH` root, allowed local roots and `inContainer` (Docker/Podman marker files) for local-path hints. With `path`, also reports `pathOnMountedVolume`: whether the target (or its nearest existing parent) has a different `st_dev` from `/` inside a container; null when not in a container or unknown.

**Access:** `read` · **MCP:** `get_storage`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `path` | query | string | no | Optional local path to check for a mounted volume inside a container |

**Example**

```bash
curl -sS "$LB_URL/api/backups/storage-root" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ storageRoot, allowedRoots, allowArbitraryLocalPaths, inContainer, pathOnMountedVolume? }`
- **401** — Missing or invalid credentials

### `GET /api/backups/{id}` — Get a backup configuration

Full config with endpoints (secrets redacted), upcoming schedule, latest run, parent/copies summaries and last validation result.

**Access:** `read` · **MCP:** `get_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Config row plus `scheduleLabel`, `timezone`, `nextRun`, `nextRunFormatted`, `latestRun`, `parent`, `copies`, `lastValidation: { ok, at, checks }`
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found

Example response (200):

```json
{
  "id": "cfg_1",
  "name": "NAS app data",
  "sourceKind": "server",
  "serverId": "srv_1",
  "sourceType": "path",
  "sourcePath": "/srv/app/data",
  "destinationKind": "local",
  "destinationPath": "/backups/nas/app-data",
  "schedule": "0 2 * * *",
  "enabled": true,
  "enableEncryption": false,
  "enableDedup": false,
  "scheduleLabel": "every day at 02:00",
  "nextRun": "2026-01-02T02:00:00.000Z",
  "latestRun": null,
  "parent": null,
  "copies": [],
  "lastValidation": {
    "ok": true,
    "at": "2026-01-01T01:00:00.000Z",
    "checks": []
  }
}
```

### `PUT /api/backups/{id}` — Update a backup configuration (partial merge)

Partial merge: omitted keys keep the stored value, `null` clears, a value sets. `copyOfConfigId` is immutable. Same validation, key, `remote_exec` and destination-conflict rules as create; reschedules when enabled.

**Access:** `write` · **MCP:** `update_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no | Display name |
| `sourceKind` | string | no | Where the data is read from · enum: `local`, `server`, `s3`, `git` |
| `serverId` | string \| null | no | Source server id, when `sourceKind` is `server` |
| `sourceS3ProfileId` | string \| null | no | Source S3 profile id, when `sourceKind` is `s3` |
| `sourceGitRepoId` | string \| null | no | Git repository id, when `sourceKind` is `git` |
| `destinationKind` | string | no | Where the backup is stored; `peer` is Bro Space · enum: `local`, `server`, `s3`, `peer` |
| `destinationServerId` | string \| null | no | Destination server id, when `destinationKind` is `server` |
| `destinationS3ProfileId` | string \| null | no | Destination S3 profile id, when `destinationKind` is `s3` |
| `destinationPeerId` | string \| null | no | Bro Space peer id, when `destinationKind` is `peer` |
| `sourceType` | string | no | What is backed up; `s3` sources only support `path`, `lazybackup_instance` is local only · enum: `path`, `docker_volume`, `database`, `lazybackup_instance`, `git_repo` |
| `sourcePath` | string | no | Folder or file, S3 prefix, Docker volume name, database name, or SQLite file, depending on `sourceType` |
| `destinationPath` | string | no | Folder or prefix; must not be used by another backup. Local paths must be under `BACKUP_STORAGE_PATH` |
| `schedule` | string | no | 5-field cron in the app timezone; required unless `copyOfConfigId` is set |
| `excludePatterns` | string \| null | no | rsync-style patterns, one per line; `path` sources only |
| `includePaths` | string \| null | no | Only these paths under the source folder, one per line (relative, literal names, max 200). Folder `path` backups from this host or a server only; not S3 |
| `preBackupCommands` | string \| null | no | Shell commands run on the source first; a failure stops the run. Tokens need `remote_exec` |
| `postBackupCommands` | string \| null | no | Shell commands run after a successful run; a failure is only logged. Tokens need `remote_exec` |
| `onFailureCommands` | string \| null | no | Shell commands run when a run fails or hits its time limit, and on a user cancel when pre-backup commands had started (`LB_STATUS=cancelled`). Tokens need `remote_exec` |
| `stopContainers` | string[] \| null | no | Container names stopped while a path or Docker volume backup is copied, then started again (max 200; local/server sources only). Tokens need `remote_exec` |
| `stopVolumeContainers` | boolean \| null | no | Docker volumes only: stop every running container that uses the volume during the backup, then start those again. Tokens need `remote_exec` |
| `dbEngine` | string \| null | no | Database engine, when `sourceType` is `database` · enum: `postgres`, `mysql`, `mariadb`, `sqlite` |
| `dbClient` | string \| null | no | Use the dump tool on the host (`native`) or inside a container (`docker`). The official image has no pg_dump/mysqldump; prefer a server source with `docker` · enum: `native`, `docker` |
| `dbContainer` | string \| null | no | Container name, when `dbClient` is `docker`. In the UI, picking a container replaces connection fields you have not edited |
| `dbHost` | string \| null | no | Database host as seen by the dump tool |
| `dbPort` | integer \| null | no | Database port; empty uses the engine default · 1–65535 |
| `dbUser` | string \| null | no | Database user |
| `dbPassword` | string \| null | no | Database password; never returned. Blank on update keeps the stored one |
| `instanceBackupPassphrase` | string \| null | no | Passphrase for `lazybackup_instance` archives; required unless the destination is local. Never returned |
| `enabled` | boolean \| null | no | Run on schedule |
| `enableEncryption` | boolean \| null | no | Encrypt with the active age key before storing; always on for `peer` |
| `enableDedup` | boolean \| null | no | Store only new chunks; a folder becomes an archive instead of a browsable copy. Omitted on create picks a default for the source and destination |
| `deleteExtraneous` | boolean \| null | no | Delete files at the destination that are gone from the source; plain folder backups only. Has no effect with versioning. Older versions, dedup storage and archives in the same folder are kept. On create, true makes an omitted enableVersioning default to false |
| `preserveMetadata` | boolean \| null | no | Keep hard links, ACLs, xattrs and numeric ids; plain folder backups between local and server only |
| `allowEmptySource` | boolean \| null | no | Let a run with no source files continue. By default it fails, leaving the destination untouched, when an earlier run had files; folder, Docker volume and database backups, and linked copies |
| `bandwidthLimitKbps` | integer \| null | no | Transfer cap in KiB/s; null is unlimited · 1–10000000 |
| `runTimeoutMinutes` | integer \| null | no | Stop a run after this many minutes; null is no limit · 1–10080 |
| `restoreTestIntervalDays` | integer \| null | no | Days between automatic restore tests; null or 0 is off · 0–365 |
| `restoreTestImage` | string \| null | no | Docker image for database restore tests; null picks one. Tokens need `remote_exec` · max 512 chars |
| `successPingUrl` | string \| null | no | Optional extra success ping URL for this backup (same URL and tag rules as the global success ping); sent as well as the global one. Null/empty means none · max 2048 chars |
| `enableVersioning` | boolean \| null | no | Keep each run in its own dated folder; cannot be combined with `enableFileRetention`. Omitted on create defaults to true, or false when `enableFileRetention` is true or `deleteExtraneous` is true (the latter has no effect for Bro Space). Explicit values win; update keeps the stored value when omitted |
| `versionsToKeep` | number \| null | no | Versions to keep in `count` mode; omitted on create defaults to 7 (update keeps the stored value) · 1–100 |
| `versionRetentionMode` | string | no | `count` keeps the newest N; `gfs` keeps the newest per day, week and month · enum: `count`, `gfs` |
| `gfsKeepDaily` | integer \| null | no | Daily versions to keep in `gfs` mode · 0–1000 |
| `gfsKeepWeekly` | integer \| null | no | Weekly versions to keep in `gfs` mode · 0–1000 |
| `gfsKeepMonthly` | integer \| null | no | Monthly versions to keep in `gfs` mode · 0–1000 |
| `enableFileRetention` | boolean \| null | no | Delete files older than `retentionMaxAge`; a folder backup keeps files the source still has. On create, true makes an omitted `enableVersioning` default to false |
| `retentionMaxAge` | number \| null | no | Maximum file age, in `retentionMaxAgeUnit` · 1–3650 |
| `retentionMaxAgeUnit` | string \| null | no | Unit of `retentionMaxAge` · enum: `days`, `months` |
| `retentionMinKeep` | number \| null | no | Newest files always kept, whatever their age · 1–10000 |
| `copyOfConfigId` | string \| null | no | Create a linked copy of this backup: it stores the parent’s output in a second place after each run. Source and schedule are ignored; cannot be changed later |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/backups/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"NAS app data (nightly)","schedule":"30 3 * * *"}'
```

**Responses**

- **200** — Updated config (redacted) with endpoints and `lastValidation`
- **400** — Validation error, dangling references, missing transfer key or immutable copy parent
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Backup configuration not found
- **409** — Destination already used by another backup (`conflictingBackup`)
- **500** — Failed to update backup configuration

### `DELETE /api/backups/{id}` — Delete a backup configuration

Stops schedules, deletes linked copies, queues Bro Space deletes, removes dedup catalogs/index caches and archive indexes, and cascades history. Answers `{ success: true }` even when the id does not exist.

**Access:** `write` · **MCP:** `delete_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/backups/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Failed to delete backup configuration

### `GET /api/backups/{id}/recovery-sheet` — Recovery sheet for an instance backup

Browser session only. Plain-text download (`text/plain`, attachment) listing where the instance archive is stored, what is needed to recover (archive passphrase, storage keys, old app password), non-default environment settings and the recovery steps. Contains no secrets. Only for `lazybackup_instance` backups.

**Access:** `session` · **MCP:** none — Plain-text operator checklist for the browser download button; use the backup config and docs instead.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/recovery-sheet" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — Recovery sheet text as an attachment (`text/plain`)
- **400** — Backup is not a LazyBackup instance backup
- **401** — Session required
- **404** — Backup configuration not found

### `GET /api/backups/{id}/retention-preview` — Preview retention keep/delete split

Read-only: lists the destination with the retention listing code and reports what would be kept or deleted plus the rule for each item. Query parameters overlay unsaved policy values (validated with the same rules as save). Deletes nothing. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `preview_retention`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |
| `enableVersioning` | query | boolean | no | Overlay unsaved retention policy: enable version retention (true/false) |
| `versionsToKeep` | query | integer | no | Newest versions to keep with `versionRetentionMode=count` |
| `versionRetentionMode` | query | string | no | `count` keeps the newest N; `gfs` keeps newest per day/week/month |
| `gfsKeepDaily` | query | integer | no | GFS daily versions to keep (0–1000) |
| `gfsKeepWeekly` | query | integer | no | GFS weekly versions to keep (0–1000) |
| `gfsKeepMonthly` | query | integer | no | GFS monthly versions to keep (0–1000) |
| `enableFileRetention` | query | boolean | no | Overlay unsaved retention policy: enable age-based file retention (true/false) |
| `retentionMaxAge` | query | number | no | Max age before deletion (1–3650) |
| `retentionMaxAgeUnit` | query | string | no | Age unit |
| `retentionMinKeep` | query | number | no | Always keep the newest N files |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/retention-preview" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ supported, destinationKind, mode, timeZone, items: [{ name, date, keep, reasons }], keepCount, deleteCount, truncated, warnings, policy }` (or `{ supported: false, reason }`)
- **400** — Invalid retention policy override (`details` list)
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found
- **500** — Failed to preview retention
- **503** — Not in Node.js runtime

### `POST /api/backups/{id}/run` — Run a backup now

Starts a normal run or a linked copy immediately, bypassing the schedule queue but honoring start locks (409 while the backup, a linked copy or a restore is active).

**Access:** `write` · **MCP:** `run_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/run" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message: "Backup started successfully", historyId }`
- **400** — Linked copy cannot start (e.g. parent has no successful run)
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Backup configuration not found
- **409** — Already running, restore active or linked copy running (`historyId` included)
- **500** — Failed to run backup

Example response (200):

```json
{
  "success": true,
  "message": "Backup started successfully",
  "historyId": "hist_1"
}
```

### `GET /api/backups/{id}/storage` — Backup destination storage summary

Cached per-backup summary of files stored at the destination (5 min stale-while-revalidate). `refresh=1` re-measures once the cache is at least 60 s old.

**Access:** `read` · **MCP:** `get_backup_storage`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |
| `refresh` | query | string | no | Set to `1` to force a re-measure when the cache is ≥60 s old |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/storage" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Destination summary (kind, path, files/bytes, unique vs logical bytes, warnings)
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found
- **503** — Not in Node.js runtime

### `GET /api/backups/{id}/stored-runs` — Find backups in storage without a history row

Read-only: scan only this backup's destination (local, SSH key or S3; not Bro Space or linked copies) and list backups that have no history row yet: archives with a final name, valid dedup manifests, S3 trees with `.lazybackup-tree-v1`, and plain local/SSH tree versions (marked as possibly incomplete). Foreign entries of other configs and names already used by history are skipped. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `scan_stored_runs`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/stored-runs" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ items: [{ id, kind, name, versionName, artifactPath, createdAt, fromVersionName, complete, encrypted, fileCount, totalSize }], warnings }`, newest first
- **400** — Unsupported config (peer destination, linked copy, password-only server)
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found
- **500** — Failed to scan stored backups
- **503** — Not in Node.js runtime

### `POST /api/backups/{id}/stored-runs/import` — Import backups found in storage

Import the selected backups found by `GET /api/backups/{id}/stored-runs` as successful history rows. Each row gets the current config snapshot with the stored file's own encryption and dedup format and a log line `Imported from storage on <date>`. Requires `confirm: true`; refuses while a backup, restore or repair of this config is active (409). Repeating it is safe: imported names are skipped.

**Access:** `write` · **MCP:** `import_stored_runs`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `confirm` | boolean | yes |  |
| `ids` | string[] | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/stored-runs/import" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true,"ids":["<candidate id>"]}'
```

**Responses**

- **200** — `{ imported: [{ id, historyId, artifactPath, createdAt }], skipped: [{ id, reason }] }`
- **400** — Validation error or unsupported config
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — Backup configuration not found
- **409** — A backup, restore or repair of this config is active
- **500** — Failed to import stored backups
- **503** — Not in Node.js runtime

### `POST /api/backups/{id}/toggle` — Enable or disable a backup

Flips `enabled` and schedules or stops its cron job. Bodyless.

**Access:** `write` · **MCP:** `toggle_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/toggle" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Updated redacted config with endpoints
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Backup configuration not found
- **500** — Failed to toggle backup status

### `POST /api/backups/{id}/validate` — Validate a backup without transferring

Probes source/destination endpoints and stores the last validation result on the config. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `validate_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/validate" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ ok, checks, at }` (also persisted as `lastValidation`)
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found
- **500** — Failed to validate backup

## Verification

### `POST /api/backups/{id}/repair` — Repair deduplicated storage damage

Repairs damage found by the latest finished verification (re-reads candidate packs, salvages healthy chunks into new packs, retires damaged indexes) and runs a follow-up quick verify. Requires `confirm: true`; write tool (403 for `read_only`), logged to the audit log.

**Access:** `write` · **MCP:** `repair_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `confirm` | boolean | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/repair" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true}'
```

**Responses**

- **202** — `{ verifyId }` for the repair job; poll `GET /api/verifications/{id}`
- **400** — Missing `confirm: true` or validation error
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — Backup configuration not found
- **409** — No repairable damage or a conflicting backup/restore/check is active
- **500** — Failed to start storage repair
- **503** — Not in Node.js runtime

### `GET /api/backups/{id}/restore-test` — Restore test summary for a backup

Newest 20 restore-test runs (without logs), the active one and last success/finished timestamps. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `list_restore_tests`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/restore-test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ runs, running, lastSuccess, lastFinished }`
- **401** — Unauthorized
- **404** — Backup configuration not found
- **500** — Failed to load restore test runs
- **503** — Not in Node.js runtime

### `POST /api/backups/{id}/restore-test` — Run a restore test

Restores the latest successful live run (or `historyId`) into a disposable target and proves it loads. Returns 202 `{ verifyId, status: "running" }` or the finished row with `wait: true`. Write tool (403 for `read_only`); `lazybackup_instance` and peer destinations are unsupported (400).

**Access:** `write` · **MCP:** `test_restore`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `historyId` | string \| null | no |  |
| `wait` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/restore-test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"wait":false}'
```

**Responses**

- **200** — Finished restore-test run row (`wait: true`)
- **202** — `{ verifyId, status: "running" }`
- **400** — Validation error, unsupported config or no successful run to test
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — Backup configuration not found
- **409** — Another check/repair/restore-test of the config or a repair is active (`verifyId?`)
- **500** — Failed to start restore test
- **503** — Not in Node.js runtime

### `GET /api/backups/{id}/verify` — Verify summary for a backup

Newest 20 verification/repair runs (without logs or heavy damage lists), the active check snapshot and last successful quick/deep timestamps. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `list_verifications`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Example**

```bash
curl -sS "$LB_URL/api/backups/<id>/verify" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ runs, running, lastOk, lastDeepOk }`
- **401** — Missing or invalid credentials
- **404** — Backup configuration not found
- **500** — Failed to load verification runs
- **503** — Not in Node.js runtime

### `POST /api/backups/{id}/verify` — Start a deduplicated storage verification

Starts an async quick (metadata) or deep (`readData: true`) check of the backup's deduplicated chunk store. Returns 202 `{ verifyId, status: "running" }` or the finished row with `wait: true`. Quick checks are allowed for `read_only` tokens; deep checks return 403 for them. Conflicts (409) while a backup or another check/repair runs for the config.

**Access:** `read` · **MCP:** `verify_backup`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Backup config id |

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `readData` | boolean | no |  |
| `wait` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/backups/<id>/verify" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"readData":false,"wait":false}'
```

**Responses**

- **200** — Finished verify run row (`wait: true`)
- **202** — `{ verifyId, status: "running" }`
- **400** — Validation error or destination does not support verification
- **401** — Missing or invalid credentials
- **403** — `readData: true` requested with a `read_only` token
- **404** — Backup configuration not found
- **409** — Backup, verify/repair/restore-test job already active (`verifyId?`)
- **500** — Failed to start verification
- **503** — Not in Node.js runtime

### `GET /api/verifications/{id}` — Get a verification run

One verify/repair/restore-test row including its capped `logOutput` and parsed `result`. While running it returns the live log (`liveLog: true`, `livePhase`) and `progress`.

**Access:** `read` · **MCP:** `get_verification`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Verification run id (verifyId) |

**Example**

```bash
curl -sS "$LB_URL/api/verifications/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ id, configId, kind, readData, startTime, endTime, status, result, errorMessage, logOutput, triggeredBy, progress, liveLog?, livePhase? }`
- **401** — Missing or invalid credentials
- **404** — Verification run not found

### `POST /api/verifications/{id}/cancel` — Cancel a verification run

Stops a running/waiting check in this process (waiting mailbox checks are cancelled atomically). Bodyless.

**Access:** `write` · **MCP:** `cancel_verification`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Verification run id (verifyId) |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/verifications/<id>/cancel" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ cancelled: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Not found or not active in this process
- **409** — Verification already finished
- **500** — Failed to cancel verification run

## History

### `GET /api/history` — List backup history

Newest runs first without `logOutput`, with delivery state, retry lifecycle, artifact damage and `hasWarnings` (a successful run whose log holds a warning). `running` rows have `live`: the run is executing in this process now. Query parameters are parsed by hand; the schemas document their types and bounds.

**Access:** `read` · **MCP:** `list_history`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `limit` | query | integer | no | Page size; values are clamped to 1–500 (default 500) |
| `offset` | query | integer | no | Rows to skip (default 0) |
| `status` | query | string | no | `running`, `success`, `failed`, or `waiting` (Bro Space staged, not yet ACKed) |
| `configId` | query | string | no | Backup config id (`backupId` is accepted as a legacy alias) |
| `search` | query | string | no | Case-insensitive match on backup name, server name, source or destination path |
| `day` | query | string | no | Single calendar day in the app timezone (`YYYY-MM-DD`) |
| `from` | query | string | no | Inclusive start day key (`YYYY-MM-DD`, app timezone) |
| `to` | query | string | no | Inclusive end day key (`YYYY-MM-DD`, app timezone) |

**Example**

```bash
curl -sS "$LB_URL/api/history" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ history, pagination: { total, limit, offset, hasMore }, filters: { status, configId, configName, search, day, from, to } }`
- **401** — Missing or invalid credentials

Example response (200):

```json
{
  "history": [
    {
      "id": "hist_1",
      "configId": "cfg_1",
      "status": "success",
      "startTime": "2026-01-01T02:00:00.000Z",
      "endTime": "2026-01-01T02:00:12.000Z",
      "fileCount": 120,
      "totalSize": 52428800,
      "transferredSize": 1048576,
      "artifactPath": "/backups/nas/app-data",
      "retryState": null,
      "retryAt": null,
      "recoveredByHistoryId": null
    }
  ],
  "pagination": {
    "total": 1,
    "limit": 500,
    "offset": 0,
    "hasMore": false
  },
  "filters": {
    "status": null,
    "configId": null,
    "configName": null,
    "search": null,
    "day": null,
    "from": null,
    "to": null
  }
}
```

### `GET /api/history/stats` — Backup history statistics

Totals, status counts, success rate (finished runs), average size and optionally the last 10 runs for a chart.

**Access:** `read` · **MCP:** `get_history_stats`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `chartData` | query | string | no | Set to `true` to include `chartHistory` |

**Example**

```bash
curl -sS "$LB_URL/api/history/stats" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ totalBackups, statusCounts, successRate, avgSize, recentBackup, chartHistory }`
- **401** — Missing or invalid credentials

### `GET /api/history/{id}` — Get a history entry

Full run row including `logOutput`, `artifactDamage`, delivery state/error/progress, retry fields and `restoreDefaults`. While `running`, the live log/phase is served with `liveLog: true` when available.

**Access:** `read` · **MCP:** `get_history`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |

**Example**

```bash
curl -sS "$LB_URL/api/history/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Run row with `logOutput`, `configSnapshot`, `artifactPath`, `artifactSha256`, `deliveryState`, `deliveryError`, `deliveryProgress`, `artifactDamage`, `sourceHasFiles` (whether the source had files/tables to back up; null when unknown or not a path/volume/database run), `hasWarnings` (a successful run whose log holds a warning; null on failed or running rows), retry fields and `backupConfig`
- **401** — Missing or invalid credentials
- **404** — Backup history entry not found

Example response (200):

```json
{
  "id": "hist_1",
  "configId": "cfg_1",
  "status": "success",
  "startTime": "2026-01-01T02:00:00.000Z",
  "endTime": "2026-01-01T02:00:12.000Z",
  "artifactPath": "/backups/nas/app-data/2026-01-01_02-00-00",
  "logOutput": "Path backup completed successfully",
  "artifactDamage": null,
  "sourceHasFiles": true,
  "hasWarnings": false,
  "deliveryState": "local",
  "deliveryError": null,
  "deliveryProgress": null,
  "retryState": null,
  "retryAt": null,
  "recoveredByHistoryId": null,
  "restoreDefaults": {
    "targetPath": "/srv/app/data"
  }
}
```

### `DELETE /api/history/{id}` — Delete a history entry

Deletes the row, queues Bro Space deletes for its artifacts and removes its archive index cache. Does not delete the artifact from local/SSH/S3 destinations.

**Access:** `write` · **MCP:** `delete_history`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/history/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ message: "Backup history entry deleted successfully" }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Backup history entry not found
- **500** — Failed to delete backup history entry

### `POST /api/history/{id}/cancel` — Cancel a running backup

Aborts a backup active in this process. The run ends failed with `Cancelled by user`, fires no failure webhook, and a cancelled linked copy is not started. On-failure commands run with `LB_STATUS=cancelled` when the run had already started its pre-backup commands. Bodyless.

**Access:** `write` · **MCP:** `cancel_run`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/history/<id>/cancel" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message: "Cancellation requested", historyId }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — History entry not found or run is not active in this process
- **409** — Run already finished
- **500** — Failed to cancel backup run

### `GET /api/history/{id}/download` — Download a backup artifact

Streams the artifact as an attachment (plaintext; dedup manifests are materialized, encrypted archives stay encrypted as `.age`). Download is a GET but contents are data: `read_only` tokens get 403. `retry=1` forgets a failed Bro recall first.

**Access:** `write` · **MCP:** none — MCP tools return JSON and do not stream backup artifacts; use GET with a non-read_only token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |
| `retry` | query | string | no | Set to `1` to retry a failed Bro Space recall before downloading |
| `acceptChanged` | query | string | no | Set to `1` to download a complete file that differs from the run’s record (see the 409) |

**Example**

```bash
curl -sS "$LB_URL/api/history/<id>/download" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Artifact bytes with `Content-Type: application/octet-stream`, `Content-Disposition` and `Content-Length` when known (`application/octet-stream`)
- **202** — Bro Space recall pending: `{ status: "waiting", recallId, message }`
- **400** — Artifact removed, damaged or cannot be downloaded / recall blocked
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — History entry or backup configuration not found
- **409** — The file is complete but is not the one this run recorded; repeat with `acceptChanged=1`

### `GET /api/history/{id}/files` — Browse or search files inside a backup run

Lists a directory (`path`) or searches (`search`) inside a successful path or Docker volume run. Returns 202 while an archive index is built in the background or a Bro recall is pending. Files are data: `read_only` tokens get 403.

**Access:** `write` · **MCP:** `list_backup_files`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |
| `path` | query | string | no | Directory relative to the backup root (omit for root) |
| `search` | query | string | no | Case-insensitive substring search |
| `cursor` | query | string | no | Opaque `nextCursor` from the previous page |
| `limit` | query | integer | no | Page size (1–500) |

**Example**

```bash
curl -sS "$LB_URL/api/history/<id>/files" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ status: "ready", entries: [{ name, path, type, size, mtime, mode, linkTarget? }], nextCursor, truncated? }`
- **202** — `{ status: "indexing", progress? }` or `{ status: "waiting", recallId, message }`
- **400** — Unsupported run type or invalid path
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — History entry not found

### `GET /api/history/{id}/files/download` — Download individual files from a backup run

Streams one file or a folder/selection as `tar.gz` (always plaintext). Repeat `path` for multiple entries. `check=1` validates the selection and answers JSON `{ status: "ready", filename, contentType, contentLength }` instead of content. Files are data: `read_only` tokens get 403.

**Access:** `write` · **MCP:** none — MCP tools return JSON and do not stream file contents; use GET with a non-read_only token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |
| `path` | query | string[] | yes | Relative path to download; repeat for multiple paths |
| `check` | query | string | no | Set to `1` to validate the selection without returning content |

**Example**

```bash
curl -sS "$LB_URL/api/history/<id>/files/download?path=<path>1&path=<path>2" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — File bytes or `tar.gz` stream (or the JSON check result when `check=1`) (`application/octet-stream`)
- **202** — `{ status: "indexing" }` or `{ status: "waiting", recallId, message }`
- **400** — No path given, unsupported run or blocked selection
- **401** — Missing or invalid credentials
- **403** — Token is `read_only`
- **404** — History entry not found

## Restore

### `POST /api/history/{id}/restore` — Restore a backup run

Restores a path, Docker volume, database or Git run. Requires `confirm: true`. By default starts an async job and returns 202 `{ restoreId, status: "running" }`; pass `?wait=1` or `wait: true` to wait for the result. Changing the target path/database/volume/host requires `allowRetarget: true` and a `remote_exec` token. Database restores (Postgres/MySQL/MariaDB) accept `databaseTarget` `{ client?, container?, host?, port?, user?, password? }` for another target server or credentials (omitted fields use the run’s settings; leave `password` out to use the saved one; changing host/client/container/user is a retarget) and `createDatabase: true` to create the target database if missing after the whole dump passed verification (never dropped on failure; roles/grants are not in the dump). `includePaths` enables selective restore for path/volume runs. `retry: true` forgets a failed Bro recall first. `acceptChangedArtifact: true` uses a complete file that differs from the run’s record, which is normal after recovering an instance from an older copy of its data: when it was made and with which settings is unknown, and a file that fails its own checks is refused anyway.

**Access:** `write` · **MCP:** `restore_history`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | History entry id |
| `wait` | query | string | no | Set to `1` (or send `wait: true`) to wait for completion |

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `confirm` | boolean | yes |  |
| `allowRetarget` | boolean | no |  |
| `volumeName` | string | no |  |
| `databaseName` | string | no |  |
| `databaseTarget` | object | no |  |
| `createDatabase` | boolean | no |  |
| `targetPath` | string | no |  |
| `targetServerId` | string \| null | no |  |
| `includePaths` | string[] | no |  |
| `acceptChangedArtifact` | boolean | no |  |
| `wait` | boolean | no |  |
| `retry` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/history/<id>/restore" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true}'
```

**Responses**

- **200** — Completed restore (wait mode): `{ success: true, targetPath? | database? | volumeName?, restoreId?, log }`
- **202** — `{ restoreId, status: "running" }` or pending Bro recall `{ status: "waiting", recallId, message }`
- **400** — Confirm missing, validation error, unsupported source type or peer recall blocked/failed
- **401** — Missing or invalid credentials
- **403** — Retarget needs `remote_exec` or token is `read_only`
- **404** — Backup history entry not found
- **409** — A restore for this run/config is already active, a backup is running, or (wait mode) the stored file is not the one this run recorded
- **502** — Retarget server unreachable

### `GET /api/restores` — List restore attempts

Newest first, without `logOutput`. Optional `configId` / `historyId` filters and `limit` (1–200, default 50).

**Access:** `read` · **MCP:** `list_restores`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `configId` | query | string | no | Backup config id |
| `historyId` | query | string | no | History entry id |
| `limit` | query | integer | no | Page size (1–200, default 50) |

**Example**

```bash
curl -sS "$LB_URL/api/restores" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ restores: [{ id, historyId, configId, sourceType, target, startTime, endTime, status, errorMessage, triggeredBy }], limit }`
- **401** — Unauthorized

### `GET /api/restores/{id}` — Get a restore attempt

One restore row including its capped `logOutput`; while running returns the live log (`liveLog: true`, `livePhase`). A pending Bro recall returns `{ status: "waiting", recallId, message }`.

**Access:** `read` · **MCP:** `get_restore`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Restore run id (restoreId) |

**Example**

```bash
curl -sS "$LB_URL/api/restores/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ id, historyId, configId, sourceType, target, startTime, endTime, status, errorMessage, logOutput, triggeredBy, liveLog?, livePhase? }`
- **401** — Unauthorized
- **404** — Restore run not found

### `POST /api/restores/{id}/cancel` — Cancel a running restore

Aborts a restore active in this process. The row ends failed with `Cancelled by user` and its log warns that the target may be partially modified. Bodyless.

**Access:** `write` · **MCP:** `cancel_restore`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Restore run id (restoreId) |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/restores/<id>/cancel" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ cancelled: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Restore not found or not active in this process
- **409** — Restore already finished
- **500** — Failed to cancel restore run

## Servers

### `GET /api/servers` — List SSH servers

Lists configured SSH servers with secrets redacted (`hasPassword`, `hasPrivateKey` flags).

**Access:** `read` · **MCP:** `list_servers`

**Example**

```bash
curl -sS "$LB_URL/api/servers" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Array of server rows: `{ id, name, host, port, username, authType, sshKeyId, systemKeyPath, hasPassword, hasPrivateKey, sshKey?, createdAt, updatedAt }`
- **401** — Unauthorized

Example response (200):

```json
[
  {
    "id": "srv_1",
    "name": "nas",
    "host": "192.168.1.20",
    "port": 22,
    "username": "backup",
    "authType": "key",
    "sshKeyId": "key_1",
    "systemKeyPath": null,
    "hasPassword": false,
    "hasPrivateKey": false,
    "sshKey": {
      "id": "key_1",
      "name": "nas-key"
    }
  }
]
```

### `POST /api/servers` — Create an SSH server

Validates credentials and stores the server. Password auth works for probes; transfers need key auth (`privateKey`, `sshKeyId` or `systemKeyPath`).

**Access:** `write` · **MCP:** `create_server`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `host` | string | yes |  |
| `port` | integer | no | default: `22` · 1–65535 |
| `username` | string | yes |  |
| `authType` | string | yes | enum: `password`, `key` |
| `password` | string \| null | no |  |
| `privateKey` | string \| null | no |  |
| `sshKeyId` | string \| null | no |  |
| `systemKeyPath` | string \| null | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"nas","host":"192.168.1.20","port":22,"username":"backup","authType":"key","sshKeyId":"key_1"}'
```

**Responses**

- **201** — Redacted server row (no password/privateKey)
- **400** — Validation error, missing credentials or unusable key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Failed to create server

### `POST /api/servers/test` — Test server credentials without saving

Ad-hoc probe: checks SSH connectivity plus rsync/scp, Docker and sqlite3 availability from form data. Denied for `read_only` tokens because the target is caller-supplied.

**Access:** `write` · **MCP:** none — Ad-hoc probe with caller-supplied target/credentials; save the stored resource and test it by id instead (test_server).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no |  |
| `host` | string | yes |  |
| `port` | integer | no | default: `22` · 1–65535 |
| `username` | string | yes |  |
| `authType` | string | yes | enum: `password`, `key` |
| `password` | string \| null | no |  |
| `privateKey` | string \| null | no |  |
| `sshKeyId` | string \| null | no |  |
| `systemKeyPath` | string \| null | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers/test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"host":"string","username":"string","authType":"password"}'
```

**Responses**

- **200** — Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`
- **400** — Missing required fields
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Probe failed or not in Node.js runtime

### `GET /api/servers/{id}` — Get an SSH server

Redacted server row plus `usedByBackups: [{ id, name, roles: ["source"|"destination"] }]`.

**Access:** `read` · **MCP:** `list_servers`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS "$LB_URL/api/servers/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Server row with `hasPassword`/`hasPrivateKey`, `sshKey?` and `usedByBackups`
- **401** — Missing or invalid credentials
- **404** — Server not found

### `PUT /api/servers/{id}` — Update an SSH server (partial merge)

Partial update: omitted keys keep the stored value; blank secrets keep the stored secret; explicit null clears key fields. Changing to password auth clears key fields and vice versa.

**Access:** `write` · **MCP:** `update_server`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no |  |
| `host` | string | no |  |
| `port` | integer | no | default: `22` · 1–65535 |
| `username` | string | no |  |
| `authType` | string | no | enum: `password`, `key` |
| `password` | string \| null | no |  |
| `privateKey` | string \| null | no |  |
| `sshKeyId` | string \| null | no |  |
| `systemKeyPath` | string \| null | no |  |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/servers/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"nas-2","port":2222}'
```

**Responses**

- **200** — Updated redacted server row
- **400** — Validation error or unusable key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Server not found

### `DELETE /api/servers/{id}` — Delete an SSH server

Refuses while backup configs still reference the server.

**Access:** `write` · **MCP:** `delete_server`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/servers/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Server not found
- **409** — Server is used by backups (`backups: [{ id, name, roles }]`)

### `POST /api/servers/{id}/authorize-key` — Authorize a public key on a server

Adds the caller’s OpenSSH public key to the server's `~/.ssh/authorized_keys` using the stored credentials. Requires `authorize_keys` or `remote_exec` permission (can be combined with `read_only`).

**Access:** `authorize_keys` · **MCP:** none — Adding or removing a caller public key in authorized_keys is an SSH shell-level action for browser sessions or authorize_keys API tokens.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `publicKey` | string | yes | max 8192 chars |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers/<id>/authorize-key" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"publicKey":"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… agent@laptop"}'
```

**Responses**

- **200** — `{ ok: true, serverId, serverName, fingerprint, status }`
- **400** — Validation error or invalid public key
- **401** — Missing or invalid credentials
- **403** — Token lacks `authorize_keys`/`remote_exec`
- **404** — Server not found
- **502** — SSH update failed

### `DELETE /api/servers/{id}/authorize-key` — Remove an authorized public key from a server

Removes the caller’s OpenSSH public key from the server's `~/.ssh/authorized_keys` using the stored credentials. Requires `authorize_keys` or `remote_exec` permission.

**Access:** `authorize_keys` · **MCP:** none — Adding or removing a caller public key in authorized_keys is an SSH shell-level action for browser sessions or authorize_keys API tokens.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `publicKey` | string | yes | max 8192 chars |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/servers/<id>/authorize-key" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"publicKey":"string"}'
```

**Responses**

- **200** — `{ ok: true, serverId, serverName, fingerprint, status }`
- **400** — Validation error or invalid public key
- **401** — Missing or invalid credentials
- **403** — Token lacks `authorize_keys`/`remote_exec`
- **404** — Server not found
- **502** — SSH update failed

### `POST /api/servers/{id}/convert-to-key` — Switch a server to SSH key auth

Generates a vault key, installs it on the server with the stored password, verifies key login and clears the stored password.

**Access:** `write` · **MCP:** `convert_server_to_key`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers/<id>/convert-to-key" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ serverId, sshKeyId, fingerprint }`
- **400** — Server is not password-auth or conversion is not applicable
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Server not found
- **500** — Key login could not be verified
- **502** — Could not connect or install the key

### `POST /api/servers/{id}/exec` — Run a command on a server

Runs a shell command over SSH on a configured server. Requires `confirm: true` and the `remote_exec` permission for Bearer tokens; output is truncated at 16 000 characters.

**Access:** `remote_exec` · **MCP:** `exec_command`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `command` | string | yes | max 8000 chars |
| `confirm` | boolean | yes |  |
| `timeoutMs` | integer | no | 1000–300000 |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers/<id>/exec" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command":"df -h /backups","confirm":true,"timeoutMs":60000}'
```

**Responses**

- **200** — `{ serverId, serverName, command, exitCode, stdout, stderr, truncated, log }`
- **400** — Validation error or `confirm` missing
- **401** — Missing or invalid credentials
- **403** — Token lacks `remote_exec`
- **404** — Server not found
- **500** — Command failed to run

### `GET /api/servers/{id}/test` — Test a stored server

SSH connectivity and rsync/scp, Docker and sqlite3 capability check using the stored server credentials. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `test_server`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS "$LB_URL/api/servers/<id>/test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`
- **401** — Missing or invalid credentials
- **404** — Server not found
- **500** — Probe failed or not in Node.js runtime

### `POST /api/servers/{id}/test` — Test a stored server (POST alias)

Same stored-endpoint probe as `GET /api/servers/{id}/test`. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `test_server`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/servers/<id>/test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`
- **401** — Missing or invalid credentials
- **404** — Server not found
- **500** — Probe failed or not in Node.js runtime

## Docker

### `GET /api/docker/containers` — List Docker containers on this host

Lists running containers from the local Docker socket. With `volume`, also returns `volumeContainers`: running containers using that volume with their image and detected database engine (`postgres|mysql|mariadb|mongo|null`).

**Access:** `read` · **MCP:** `list_docker_containers`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `volume` | query | string | no | Volume name to list its running containers and database image kind |

**Example**

```bash
curl -sS "$LB_URL/api/docker/containers" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ containers }` or, with `volume`, `{ containers, volumeContainers }`
- **400** — Docker unavailable (`code` included)
- **401** — Missing or invalid credentials
- **500** — Not in Node.js runtime

### `GET /api/docker/containers/{name}/db-hints` — Infer DB credentials for a local container

Inspects a local container and infers database connection hints. Bearer callers get `hasPassword` instead of the live password.

**Access:** `read` · **MCP:** `get_container_db_hints`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `name` | path | string | yes | Container name (URL-encoded if needed) |

**Example**

```bash
curl -sS "$LB_URL/api/docker/containers/<name>/db-hints" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ hints }`
- **400** — Docker unavailable or container not found
- **401** — Missing or invalid credentials
- **500** — Not in Node.js runtime

### `GET /api/docker/volumes` — List Docker volumes on this host

Lists named volumes from the local Docker socket.

**Access:** `read` · **MCP:** `list_docker_volumes`

**Example**

```bash
curl -sS "$LB_URL/api/docker/volumes" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ volumes }`
- **400** — Docker unavailable (`code` included)
- **401** — Missing or invalid credentials
- **500** — Not in Node.js runtime

### `GET /api/servers/{id}/docker/containers` — List Docker containers on a server

Lists running containers on a configured SSH server. With `volume`, also returns `volumeContainers`: running containers using that volume with their image and detected database engine (`postgres|mysql|mariadb|mongo|null`).

**Access:** `read` · **MCP:** `list_docker_containers`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |
| `volume` | query | string | no | Volume name to list its running containers and database image kind |

**Example**

```bash
curl -sS "$LB_URL/api/servers/<id>/docker/containers" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ containers }` or, with `volume`, `{ containers, volumeContainers }`
- **400** — Docker unavailable or SSH error
- **401** — Missing or invalid credentials
- **404** — Server not found

### `GET /api/servers/{id}/docker/containers/{name}/db-hints` — Infer DB credentials for a server container

Inspects a container and infers Postgres/MySQL/MariaDB engine, user, password and database from its environment. Bearer callers get `hasPassword` instead of the live password.

**Access:** `read` · **MCP:** `get_container_db_hints`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |
| `name` | path | string | yes | Container name (URL-encoded if needed) |

**Example**

```bash
curl -sS "$LB_URL/api/servers/<id>/docker/containers/<name>/db-hints" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ hints }`
- **400** — Docker unavailable, container not found or SSH error
- **401** — Missing or invalid credentials
- **404** — Server not found

### `GET /api/servers/{id}/docker/volumes` — List Docker volumes on a server

Lists named Docker volumes on a configured SSH server.

**Access:** `read` · **MCP:** `list_docker_volumes`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Server id |

**Example**

```bash
curl -sS "$LB_URL/api/servers/<id>/docker/volumes" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ volumes }`
- **400** — Docker unavailable or SSH error
- **401** — Missing or invalid credentials
- **404** — Server not found

## S3

### `GET /api/s3-profiles` — List S3 profiles

Lists S3-compatible profiles with `secretAccessKey` removed and `hasSecretAccessKey`. Bearer/MCP callers also get a masked `accessKeyId`; cookie sessions keep the full key id for the edit form.

**Access:** `read` · **MCP:** `list_s3_profiles`

**Example**

```bash
curl -sS "$LB_URL/api/s3-profiles" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Array of `{ id, name, endpoint, region, bucket, accessKeyId, forcePathStyle, allowPrivateEndpoint, hasSecretAccessKey, createdAt, updatedAt }`
- **401** — Missing or invalid credentials

Example response (200):

```json
[
  {
    "id": "s3_1",
    "name": "minio",
    "endpoint": "https://minio.lan",
    "region": "us-east-1",
    "bucket": "backups",
    "accessKeyId": "mini…",
    "forcePathStyle": true,
    "allowPrivateEndpoint": true,
    "hasSecretAccessKey": true
  }
]
```

### `POST /api/s3-profiles` — Create an S3 profile

Validates bucket/endpoint rules and stores the profile. Private (LAN) endpoints need `allowPrivateEndpoint: true` (with a `remote_exec` token for Bearer callers) or `ALLOW_PRIVATE_S3_ENDPOINTS=true`; loopback, link-local and metadata addresses stay refused with the checkbox alone.

**Access:** `write` · **MCP:** `create_s3_profile`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `endpoint` | string | yes |  |
| `region` | string | no | default: `"us-east-1"` |
| `bucket` | string | yes |  |
| `accessKeyId` | string | yes |  |
| `secretAccessKey` | string | yes |  |
| `forcePathStyle` | boolean | no | default: `true` |
| `allowPrivateEndpoint` | boolean | no | default: `false` |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/s3-profiles" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"minio","endpoint":"http://192.168.1.20:9000","region":"us-east-1","bucket":"backups","accessKeyId":"minioadmin","secretAccessKey":"minioadmin-secret","forcePathStyle":true,"allowPrivateEndpoint":true}'
```

**Responses**

- **201** — Redacted profile row
- **400** — Validation error, invalid bucket/endpoint or blocked address
- **401** — Missing or invalid credentials
- **403** — Bearer token without `remote_exec` tried to set `allowPrivateEndpoint`

### `POST /api/s3-profiles/test` — Test S3 credentials without saving

Ad-hoc probe with caller-supplied endpoint/credentials. Denied for `read_only` tokens; `allowPrivateEndpoint: true` needs `remote_exec` for Bearer callers.

**Access:** `write` · **MCP:** none — Ad-hoc probe with caller-supplied target/credentials; save the stored resource and test it by id instead (test_s3_profile).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `endpoint` | string | yes |  |
| `region` | string | no | default: `"us-east-1"` |
| `bucket` | string | yes |  |
| `accessKeyId` | string | yes |  |
| `secretAccessKey` | string | yes |  |
| `forcePathStyle` | boolean | no | default: `true` |
| `allowPrivateEndpoint` | boolean | no | default: `false` |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/s3-profiles/test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"string","endpoint":"string","bucket":"string","accessKeyId":"string","secretAccessKey":"string"}'
```

**Responses**

- **200** — `{ success: true, message: "S3 connection OK" }`
- **400** — Validation error or connection failed
- **401** — Missing or invalid credentials
- **403** — Bearer token without `remote_exec` tried to enable `allowPrivateEndpoint`

### `GET /api/s3-profiles/{id}` — Get an S3 profile

Redacted profile row plus `usedByBackups: [{ id, name, roles: ["source"|"destination"] }]`.

**Access:** `read` · **MCP:** `get_s3_profile`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | S3 profile id |

**Example**

```bash
curl -sS "$LB_URL/api/s3-profiles/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Profile row with `hasSecretAccessKey` and `usedByBackups`
- **401** — Missing or invalid credentials
- **404** — S3 profile not found

### `PUT /api/s3-profiles/{id}` — Update an S3 profile (partial merge)

Partial update: omitted keys keep the stored value; an omitted or blank `secretAccessKey` keeps the stored secret. Setting `allowPrivateEndpoint: true` on a public profile needs a `remote_exec` Bearer token. Invalidates cached S3 clients.

**Access:** `write` · **MCP:** `update_s3_profile`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | S3 profile id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no |  |
| `endpoint` | string | no |  |
| `region` | string | no |  |
| `bucket` | string | no |  |
| `accessKeyId` | string | no |  |
| `secretAccessKey` | string | no |  |
| `forcePathStyle` | boolean | no |  |
| `allowPrivateEndpoint` | boolean | no |  |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/s3-profiles/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bucket":"backups-v2","forcePathStyle":false}'
```

**Responses**

- **200** — Updated redacted profile row
- **400** — Validation error or invalid bucket/endpoint
- **401** — Missing or invalid credentials
- **403** — Bearer token without `remote_exec` tried to enable `allowPrivateEndpoint`
- **404** — S3 profile not found

### `DELETE /api/s3-profiles/{id}` — Delete an S3 profile

Refuses while backup configs still reference the profile.

**Access:** `write` · **MCP:** `delete_s3_profile`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | S3 profile id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/s3-profiles/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — S3 profile not found
- **409** — Profile is used by backups (`backups: [{ id, name, roles }]`)

### `GET /api/s3-profiles/{id}/test` — Test a stored S3 profile

Probes the stored profile credentials. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `test_s3_profile`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | S3 profile id |

**Example**

```bash
curl -sS "$LB_URL/api/s3-profiles/<id>/test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message: "S3 connection OK" }`
- **400** — Validation error or connection failed
- **401** — Missing or invalid credentials
- **404** — S3 profile not found

## Git

### `GET /api/git-repos` — List Git repositories

Lists Git sources with the referenced SSH key metadata (no secrets).

**Access:** `read` · **MCP:** `list_git_repos`

**Example**

```bash
curl -sS "$LB_URL/api/git-repos" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Array of `{ id, name, url, sshKeyId, sshKey: { id, name } | null, createdAt, updatedAt }`
- **401** — Missing or invalid credentials

Example response (200):

```json
[
  {
    "id": "git_1",
    "name": "dotfiles",
    "url": "git@github.com:acme/dotfiles.git",
    "sshKeyId": "key_1",
    "sshKey": {
      "id": "key_1",
      "name": "git-deploy"
    }
  }
]
```

### `POST /api/git-repos` — Create a Git repository

Validates the Git URL and stores the repository. SSH URLs require a stored SSH key; public HTTPS URLs may omit it.

**Access:** `write` · **MCP:** `create_git_repo`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `url` | string | yes |  |
| `sshKeyId` | string \| null | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/git-repos" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"dotfiles","url":"git@github.com:acme/dotfiles.git","sshKeyId":"key_1"}'
```

**Responses**

- **201** — Git repository row
- **400** — Validation error or unusable SSH key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request

### `POST /api/git-repos/test` — Test a Git URL without saving

Ad-hoc `ls-remote` probe with caller-supplied URL. Denied for `read_only` tokens.

**Access:** `write` · **MCP:** none — Ad-hoc probe with caller-supplied target/credentials; save the stored resource and test it by id instead (test_git_repo).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `url` | string | yes |  |
| `sshKeyId` | string \| null | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/git-repos/test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"string","url":"string"}'
```

**Responses**

- **200** — `{ success: true, message, refCount }`
- **400** — Validation error, missing SSH key or clone probe failed
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request

### `GET /api/git-repos/{id}` — Get a Git repository

Repository row plus `usedByBackups: [{ id, name, roles: ["source"] }]`.

**Access:** `read` · **MCP:** `get_git_repo`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Git repository id |

**Example**

```bash
curl -sS "$LB_URL/api/git-repos/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Git repository row with `sshKey?` and `usedByBackups`
- **401** — Missing or invalid credentials
- **404** — Git repository not found

### `PUT /api/git-repos/{id}` — Update a Git repository (partial merge)

Partial update: omitted keys keep the stored value; `sshKeyId: null` clears the key. Changing the URL removes the cached bare mirror.

**Access:** `write` · **MCP:** `update_git_repo`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Git repository id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no |  |
| `url` | string | no |  |
| `sshKeyId` | string \| null | no |  |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/git-repos/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"dotfiles-main","url":"https://github.com/acme/dotfiles.git","sshKeyId":null}'
```

**Responses**

- **200** — Updated Git repository row with `sshKey?`
- **400** — Validation error or unusable SSH key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Git repository not found

### `DELETE /api/git-repos/{id}` — Delete a Git repository

Removes the cached bare mirror and refuses while backups still reference the repo.

**Access:** `write` · **MCP:** `delete_git_repo`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Git repository id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/git-repos/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Git repository not found
- **409** — Repository is used by backups (`backups: [{ id, name, roles }]`)

### `GET /api/git-repos/{id}/test` — Test a stored Git repository

Runs `ls-remote` using the stored repository URL and key. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `test_git_repo`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Git repository id |

**Example**

```bash
curl -sS "$LB_URL/api/git-repos/<id>/test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message, refCount }`
- **400** — Probe failed
- **401** — Missing or invalid credentials
- **404** — Git repository not found

## SSH keys

### `GET /api/ssh-keys` — List SSH keys

Lists stored SSH keys without PEM material (`hasPrivateKeyContent` only) plus usage. `includeSystem=true` also scans this host's `~/.ssh` for key pairs.

**Access:** `read` · **MCP:** `list_ssh_keys`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `includeSystem` | query | string | no | Set to `true` to include keys found in `~/.ssh` |

**Example**

```bash
curl -sS "$LB_URL/api/ssh-keys" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ storedKeys: [{ id, name, privateKeyPath?, publicKeyPath?, hasPrivateKeyContent, provisional, inUse, usedByServers, usedByGitRepos }], systemKeys: [{ name, privateKeyPath, publicKeyPath? }] }`
- **401** — Missing or invalid credentials

Example response (200):

```json
{
  "storedKeys": [
    {
      "id": "key_1",
      "name": "nas-key",
      "privateKeyPath": null,
      "publicKeyPath": null,
      "hasPrivateKeyContent": true,
      "provisional": false,
      "inUse": true,
      "usedByServers": [
        {
          "id": "srv_1",
          "name": "nas"
        }
      ],
      "usedByGitRepos": []
    }
  ],
  "systemKeys": []
}
```

### `POST /api/ssh-keys` — Create an SSH key from key material or a path

Validates the private key with ssh-keygen before storing it. Provide `privateKeyContent` or `privateKeyPath`, not both. Creating keys by pasting material is browser-only; agents should use `POST /api/ssh-keys/generate`.

**Access:** `write` · **MCP:** none — Creating or editing an SSH key by pasting key material is browser-only; use generate_ssh_key for a new key.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | yes |  |
| `privateKeyPath` | string | no |  |
| `publicKeyPath` | string | no |  |
| `privateKeyContent` | string | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/ssh-keys" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"string"}'
```

**Responses**

- **201** — Redacted SSH key row (`hasPrivateKeyContent`)
- **400** — Validation error, both/neither source given or unusable key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request

### `POST /api/ssh-keys/generate` — Generate an Ed25519 SSH key

Creates a stored Ed25519 key and returns its public key plus a paste-on-host `authorized_keys` install command.

**Access:** `write` · **MCP:** `generate_ssh_key`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no | max 120 chars |
| `provisional` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/ssh-keys/generate" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"agent-key"}'
```

**Responses**

- **201** — `{ id, name, publicKey, installCommand, provisional, createdAt, updatedAt }`
- **400** — Validation error
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request

Example response (201):

```json
{
  "id": "key_2",
  "name": "agent-key",
  "publicKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… lazybackup:agent-key",
  "installCommand": "mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\\n' 'ssh-ed25519 AAAA…' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
  "provisional": false,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

### `GET /api/ssh-keys/{id}` — Get an SSH key

Returns key metadata (never PEM material) plus `usedByServers` and `usedByGitRepos`.

**Access:** `read` · **MCP:** `get_ssh_key`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | SSH key id |

**Example**

```bash
curl -sS "$LB_URL/api/ssh-keys/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Redacted SSH key row with usage lists
- **401** — Missing or invalid credentials
- **404** — SSH key not found

### `PUT /api/ssh-keys/{id}` — Update an SSH key

Partial update: omitted/blank material keeps the stored key; new content replaces a stored path and vice versa; unused name/publicKeyPath changes are allowed.

**Access:** `write` · **MCP:** none — Creating or editing an SSH key by pasting key material is browser-only; use generate_ssh_key for a new key.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | SSH key id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no |  |
| `privateKeyPath` | string | no |  |
| `publicKeyPath` | string | no |  |
| `privateKeyContent` | string | no |  |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/ssh-keys/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

**Responses**

- **200** — Updated redacted SSH key row
- **400** — Validation error, both sources given or unusable key
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — SSH key not found

### `DELETE /api/ssh-keys/{id}` — Delete an SSH key

Refuses while servers or Git repositories still reference the key.

**Access:** `write` · **MCP:** `delete_ssh_key`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | SSH key id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/ssh-keys/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — SSH key not found
- **409** — Key is used (`servers`, `gitRepos`)

### `GET /api/ssh-keys/{id}/install-command` — Get the authorized_keys install command

Re-derives the public key from the stored private key and returns a paste-on-host install command.

**Access:** `read` · **MCP:** `get_ssh_key_install_command`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | SSH key id |

**Example**

```bash
curl -sS "$LB_URL/api/ssh-keys/<id>/install-command" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ id, name, publicKey, installCommand }`
- **400** — No private key material, unreadable key file or unparseable key
- **401** — Missing or invalid credentials
- **404** — SSH key not found

## System

### `GET /api/events` — Server-sent events stream

SSE stream of `backup.started|finished`, `restore.started|finished` and throttled `run.progress` events; 25 s keepalive comments. Allowed for `read_only` tokens (GET).

**Access:** `read` · **MCP:** none — MCP has no streaming transport; poll get_history/get_restore instead.

**Example**

```bash
curl -sS "$LB_URL/api/events" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `text/event-stream` with `event:`/`data:` JSON frames (`text/event-stream`)
- **401** — Missing or invalid credentials

### `GET /api/health` — Liveness check

Public Docker/compose healthcheck; verifies that startup finished and SQLite answers `SELECT 1`. No inventory data and no error details (see the server log).

**Access:** `public` · **MCP:** none — Public liveness probe; use get_status for operator health.

**Example**

```bash
curl -sS "$LB_URL/api/health"
```

**Responses**

- **200** — `{ status: "healthy", timestamp }`
- **503** — Startup failed or the database is not readable: `{ status: "unhealthy", error, timestamp }` with a generic `error`

### `GET /api/metrics` — Prometheus metrics

Prometheus text exposition (backup health, storage, dedup verification, restore tests, update/security gauges). DB-only scrape; a `read_only` token can scrape it.

**Access:** `read` · **MCP:** none — Prometheus scrape endpoint; scrape it with a read_only token.

**Example**

```bash
curl -sS "$LB_URL/api/metrics" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Prometheus text exposition format (`text/plain`)
- **401** — Unauthorized
- **500** — Failed to load metrics

### `GET /api/openapi.json` — OpenAPI 3.1 specification

This document, generated from the typed operation registry. Allowed for `read_only` tokens (GET); the route is behind the normal auth gate and is not a public path. The MCP endpoint `/mcp` (Streamable HTTP, Bearer auth) is documented in prose in `docs/api.md` and `docs/mcp.md`.

**Access:** `read` · **MCP:** none — The OpenAPI document is served over HTTP; MCP clients should call the typed tools directly (see get_backup_schema for the backup config shape).

**Example**

```bash
curl -sS "$LB_URL/api/openapi.json" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — OpenAPI 3.1.0 JSON document
- **401** — Missing or invalid credentials

### `GET /api/scheduler` — Whether this instance runs backups by itself

`paused` is true on an instance recovered from a backup until someone resumes it; `startup.status` is `failed` when LazyBackup did not finish starting. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** none — get_status reports the same state in its checks (schedules-paused, startup-failed).

**Example**

```bash
curl -sS "$LB_URL/api/scheduler" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ paused, pause: { since, snapshotAt } | null, startup: { status, error, failedAt } }`
- **401** — Missing or invalid credentials

### `POST /api/scheduler/restart` — Restart the backup scheduler

Stops and re-initializes all cron jobs from the stored configs. Bodyless.

**Access:** `write` · **MCP:** none — Internal scheduler maintenance endpoint; no MCP tool.

**Example**

```bash
curl -sS -X POST "$LB_URL/api/scheduler/restart" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message: "Scheduler restarted successfully" }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **409** — Schedules are paused after a recovery, or startup failed
- **500** — Failed to restart scheduler

### `POST /api/scheduler/resume` — Resume schedules on a recovered instance

Starts schedules, retries, catch-up, linked copies, verification and retention after a recovery. Only call it once the original instance is off: two instances with the same backups delete each other’s files. Harmless when nothing is paused (`resumed: false`).

**Access:** `write` · **MCP:** `resume_schedules`

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `confirm` | boolean | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/scheduler/resume" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true}'
```

**Responses**

- **200** — `{ resumed, paused: false }`
- **400** — Missing `confirm: true`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **409** — Startup failed; there is nothing to resume
- **500** — Failed to resume schedules

### `POST /api/seed` — Seed demo data (dev only)

Replaces app data with screenshot-friendly fixtures. Disabled in production (`NODE_ENV=production` returns 403).

**Access:** `write` · **MCP:** none — Dev-only demo fixtures; disabled in production and not exposed over MCP.

**Example**

```bash
curl -sS -X POST "$LB_URL/api/seed" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **201** — `{ message: "Demo data seeded for screenshots", … }`
- **401** — Missing or invalid credentials
- **403** — Seed is disabled in production
- **500** — Failed to seed database

### `GET /api/version` — Update and security advisory check

Browser session only. Running version vs latest GitHub release and affecting advisories (cached ~24 h). `refresh=1` forces a re-check at most once per 60 s.

**Access:** `session` · **MCP:** none — Browser-session update check; get_status includes update and advisory info.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `refresh` | query | string | no | Set to `1` to force a re-check (≥60 s old cache) |

**Example**

```bash
curl -sS "$LB_URL/api/version" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ current, latest, htmlUrl, updateAvailable, status, checkedAt, advisories }`
- **401** — Session required

## Status

### `GET /api/status` — Operator status and safety posture

Aggregated safety checks: auth, age key export and recovery recipients, alert channel (failure webhook or success ping), backups with only one restore point, copies on the same machine as the source (network filesystems exempt), instance backup placement, restore proof per backup in the last 90 days, latest failed runs (including linked copies), overdue schedules, restore tests, dedup verification, servers, disk and updates/advisories. Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `get_status`

**Example**

```bash
curl -sS "$LB_URL/api/status" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ generatedAt, timezone, queuedRuns, summary, auth, encryption, instanceBackup, notifications, apiTokens, backups, restores, restoreTests, dedupVerify, servers, cookieSecure, disk, update, checks }`; `notifications` includes `failureWebhookConfigured` and `successPingConfigured`.
- **401** — Unauthorized
- **500** — Failed to load status

Example response (200):

```json
{
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "timezone": "UTC",
  "queuedRuns": [],
  "summary": {
    "overall": "ok",
    "headline": "Looking good",
    "criticalCount": 0,
    "warnCount": 0,
    "okCount": 4,
    "infoCount": 0
  },
  "auth": {
    "authEnabled": true,
    "hasPassword": true,
    "hasPasskeys": false,
    "passkeyCount": 0
  },
  "notifications": {
    "failureWebhookConfigured": true,
    "successPingConfigured": false
  },
  "backups": {
    "total": 3,
    "enabled": 3,
    "encryptedOrPeerCount": 1,
    "failedLast24h": 0,
    "overdueSchedules": []
  },
  "restores": {
    "lastSuccess": null
  },
  "update": {
    "available": false,
    "latest": "0.10.0",
    "htmlUrl": null,
    "current": "0.10.0",
    "advisories": []
  },
  "checks": []
}
```

## Dashboard

### `GET /api/dashboard` — Dashboard summary

Counts, status breakdown, success rate, storage bytes, daily chart, recent history, last failure/success and upcoming runs for `days` (default 30, 1–365).

**Access:** `read` · **MCP:** `get_dashboard`

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `days` | query | integer | no | Window in days (1–365, default 30) |

**Example**

```bash
curl -sS "$LB_URL/api/dashboard" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ days, since, servers, s3Profiles, gitRepos, backups, enabledBackups, serverList, s3ProfileList, backupList, statusCounts, totalRuns, successRate, waitingDelivery, deliveredSuccess, transferredBytes, reportedBackupBytes, avgBackupBytes, daily, recentHistory, lastFailure, lastSuccess, timezone, upcomingBackups }`
- **401** — Missing or invalid credentials
- **500** — Failed to fetch dashboard data

### `GET /api/dashboard/storage` — Local storage totals

Cached walk of `BACKUP_STORAGE_PATH` (free/total bytes, file counts, per-backup usage) plus storage-root info.

**Access:** `read` · **MCP:** `get_storage`

**Example**

```bash
curl -sS "$LB_URL/api/dashboard/storage" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Cached storage stats (root free/total bytes, totals, per-backup entries)
- **401** — Missing or invalid credentials
- **500** — Failed to fetch storage stats

## Settings

### `GET /api/settings` — List settings

Key/value settings with auth/age secrets stripped and masked URLs/webhooks. Bearer callers get the same safe view (`redactSettingsForBearer`).

**Access:** `read` · **MCP:** `get_settings`

**Example**

```bash
curl -sS "$LB_URL/api/settings" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Object mapping setting keys to string values (sensitive keys omitted)
- **401** — Missing or invalid credentials
- **500** — Failed to fetch settings

### `POST /api/settings` — Write one setting or a batch

Writes `{ key, value }` (201 when new, 200 when updated) or `{ settings: { key: value, … } }` atomically. Validates known keys (timezone, retention, verify intervals, webhook URLs/methods, public URL/instance name, warning alerts, concurrency, retries). Auth/secret keys are refused with 403. Changing the timezone restarts the scheduler.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `settings` | object | yes |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `key` | string | yes |  |
| `value` | string | no |  |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"timezone","value":"Europe/Madrid"}'
```

**Responses**

- **200** — `{ key, value }` or `{ settings }` for a batch
- **201** — New setting `{ key, value }`
- **400** — Validation error or invalid value
- **401** — Missing or invalid credentials
- **403** — Sensitive auth key or `read_only` token
- **500** — Failed to save setting

### `DELETE /api/settings` — Delete a setting

Removes a non-sensitive setting by `?key=`. Refuses auth/secret keys with 403.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `key` | query | string | yes | Setting key to delete |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/settings?key=<key>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **400** — `key` query parameter is required
- **401** — Missing or invalid credentials
- **403** — Sensitive auth key or `read_only` token
- **500** — Failed to delete setting

### `GET /api/settings/channels` — List extra notification channels

Webhook and email (SMTP) channels beyond the main webhook. Email passwords are never returned (`hasPassword` instead). Allowed for `read_only` tokens.

**Access:** `read` · **MCP:** `get_notification_channels`

**Example**

```bash
curl -sS "$LB_URL/api/settings/channels" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Array of channels with parsed `config`, `events`, `enabled`, `hasPassword`, `lastError` and `lastSentAt`
- **401** — Missing or invalid credentials
- **500** — Failed to list notification channels

### `POST /api/settings/channels` — Create a notification channel

Creates a webhook or email channel. Webhook URLs, headers and bodies support tags; email needs SMTP host, port, TLS mode, from and to (optional user/password). `events` defaults to every failure event (warning is opt-in).

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `type` | string | yes |  |
| `name` | string | yes | max 80 chars |
| `enabled` | boolean | no |  |
| `config` | object | yes |  |
| `events` | string[] | no |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `type` | string | yes |  |
| `name` | string | yes | max 80 chars |
| `enabled` | boolean | no |  |
| `config` | object | yes |  |
| `events` | string[] | no |  |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/channels" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Ops email","type":"email","enabled":true,"config":{"host":"smtp.example.com","port":587,"tls":"starttls","from":"backup@example.com","to":["ops@example.com"]},"events":["backup.failed","restore.failed"]}'
```

**Responses**

- **201** — Created channel (email password redacted)
- **400** — Validation error
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Failed to create notification channel

### `POST /api/settings/channels/test` — Send a test for a channel config

Sends a sample `backup.failed` message with the given type/config (optionally passing `id` to reuse a stored channel and its saved email password). Failures return the real reason (HTTP status, DNS, TLS, timeout, SMTP reply) with secrets scrubbed.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | string | no |  |
| `type` | string | yes | enum: `webhook`, `email` |
| `config` | object | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/channels/test" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"webhook","config":{}}'
```

**Responses**

- **200** — `{ success: true, message: "Test notification sent" }`
- **400** — Validation error
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Failed to send test notification
- **502** — Delivery failed; `error` holds the scrubbed reason

### `GET /api/settings/channels/{id}` — Get a notification channel

One channel with its parsed config and events; the email password is never returned.

**Access:** `read` · **MCP:** none — Channels are returned redacted by get_notification_channels; there is no single-channel MCP tool.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Notification channel id |

**Example**

```bash
curl -sS "$LB_URL/api/settings/channels/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Channel view (email password redacted)
- **401** — Missing or invalid credentials
- **404** — Notification channel not found
- **500** — Failed to fetch notification channel

### `PUT /api/settings/channels/{id}` — Update a notification channel

Partial merge: omitted keys keep the stored value, `null` clears. For email, a blank/omitted password keeps the stored one; `null` clears it. Type cannot change.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Notification channel id |

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `name` | string | no | max 80 chars |
| `enabled` | boolean | no |  |
| `config` | object | no |  |
| `events` | string[] | no |  |

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/settings/channels/<id>" \
  -H "Authorization: Bearer $LB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

**Responses**

- **200** — Updated channel (email password redacted)
- **400** — Validation error
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Notification channel not found
- **500** — Failed to update notification channel

### `DELETE /api/settings/channels/{id}` — Delete a notification channel

Removes the channel and any undelivered outbox rows are dropped on the next resend pass.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Notification channel id |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/settings/channels/<id>" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true }`
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Notification channel not found
- **500** — Failed to delete notification channel

### `POST /api/settings/channels/{id}/test` — Send a test for a saved channel

Sends a sample `backup.failed` message through the stored channel and records `lastError`/`lastSentAt`. Failures return the real scrubbed reason.

**Access:** `write` · **MCP:** none — Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Notification channel id |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/channels/<id>/test" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ success: true, message: "Test notification sent" }`
- **400** — Channel configuration is invalid
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **404** — Notification channel not found
- **500** — Failed to send test notification
- **502** — Delivery failed; `error` holds the scrubbed reason

### `GET /api/settings/export` — Export non-secret configuration

Browser session only. Downloads a non-secret `lazybackup-config.json` snapshot (auth/age secrets dropped, webhook headers masked, URLs reduced to scheme + host, bodies `***`).

**Access:** `session` · **MCP:** none — Configuration export is browser-session only and includes instance metadata.

**Example**

```bash
curl -sS "$LB_URL/api/settings/export" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `lazybackup-config.json` attachment (`Content-Disposition`), `Cache-Control: no-store`
- **401** — Session required
- **500** — Failed to export configuration

### `POST /api/settings/maintenance` — Run one history-maintenance pass

Runs the janitor now (prune old history/restore/verify rows, trim logs, audit cleanup, tmp sweep, WAL checkpoint/VACUUM). Bodyless; write token needed (read_only tokens get 403).

**Access:** `write` · **MCP:** `run_maintenance`

**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/maintenance" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — Maintenance result summary
- **401** — Missing or invalid credentials
- **403** — Token permissions or step-up refused the request
- **500** — Maintenance pass failed

### `POST /api/settings/success-ping-test` — Send a test success ping

Browser session only (SSRF guard). Sends a sample `backup.succeeded` ping using the provided url/method/headers/body or the stored success ping settings; an omitted `url` falls back to the stored one.

**Access:** `session` · **MCP:** none — Webhook tests are browser-session only (SSRF guard).

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `url` | string | no |  |
| `method` | string | no | enum: `GET`, `POST`, `PUT` |
| `headers` | string | no |  |
| `body` | string | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/success-ping-test" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://hc-ping.com/00000000-0000-0000-0000-000000000000","method":"GET"}'
```

**Responses**

- **200** — `{ success: true, message: "Success ping sent" }`
- **400** — Invalid JSON, validation error, invalid headers/URL or empty URL
- **401** — Session required
- **500** — Failed to send success ping
- **502** — Success ping request failed

### `POST /api/settings/webhook-test` — Send a test failure webhook

Browser session only (SSRF guard). Sends a sample `backup.failed` payload using the provided url/method/headers/body or the stored webhook settings; an omitted `url` falls back to the stored one.

**Access:** `session` · **MCP:** none — Webhook tests are browser-session only (SSRF guard).

**Body** (optional, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `url` | string | no |  |
| `method` | string | no | enum: `GET`, `POST`, `PUT` |
| `headers` | string | no |  |
| `body` | string | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/settings/webhook-test" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://ntfy.example.com/lazybackup","method":"POST","body":"{\"title\":\"{{title}}\",\"message\":\"{{message}}\"}"}'
```

**Responses**

- **200** — `{ success: true, message: "Test notification sent" }`
- **400** — Invalid JSON, validation error, invalid headers/URL or empty URL
- **401** — Session required
- **500** — Failed to send test notification
- **502** — Webhook request failed

## Bro Space

### `GET /api/peers` — List peers, invites and instance URL

Browser session only. Returns peers with quota in GB and `storedBy` (LazyBro backups stored here), removed friends pending purge, invites and the saved instance base URL.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Example**

```bash
curl -sS "$LB_URL/api/peers" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ instanceBaseUrl, peers: [{ ...PeerPublic, quotaGb, storedBy }], removedPeers, invites }`
- **401** — Session required to manage Bro Space
- **500** — Failed to list peers

### `POST /api/peers` — Manage Bro Space pairing and peer settings

Browser session only. Discriminated by `action`. `recoveryKit` needs a locked session plus fresh step-up; `purgePeer` and `purgeStoredBackups` additionally refuse Bearer tokens with 403.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `baseUrl` | string | yes |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `label` | string | no | default: `"LazyBackup"` · max 80 chars |
| `quotaGb` | number | yes | 1–100000 |


**Option 3: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `inviteCode` | string | yes | min 10 chars |
| `label` | string | no | default: `"LazyBackup"` · max 80 chars |


**Option 4: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `inviteId` | string | yes |  |


**Option 5: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |


**Option 6: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |
| `name` | string | yes | max 80 chars |


**Option 7: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |
| `deleteNow` | boolean | no |  |


**Option 8: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |


**Option 9: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |
| `currentPassword` | string | no |  |
| `stepUpToken` | string | no | min 20 chars |


**Option 10: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |


**Option 11: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |


**Option 12: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |
| `storeLimitGb` | number \| null | yes | ≤ 100000 |


**Option 13: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |
| `enabled` | boolean | yes |  |


**Option 14: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `peerId` | string | yes |  |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"action":"createInvite","label":"bro","quotaGb":50}'
```

**Responses**

- **200** — Action result: `{ instanceBaseUrl }`, `{ success: true }`, `{ peer }`, `{ ok: true }`, `{ purged, freedBytes|usedBytes }`, `{ purged: true }` or sync result `{ ok, note }`
- **201** — Invite created `{ inviteCode, expiresAt, quotaGb }` or accepted peer row
- **400** — Validation error or peer action failed
- **401** — Session required, lock required or step-up failed
- **403** — Purge action used a Bearer token or step-up refused
- **404** — Peer, invite or removed friend not found
- **429** — Rate limited step-up

### `GET /api/peers/addresses` — Detect candidate instance addresses

Browser session only. Returns reachable base-URL candidates for the invite wizard (saved URL, Tailscale, request origin, LAN IPv4s) with reachability classes. Never dials the internet.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Example**

```bash
curl -sS "$LB_URL/api/peers/addresses" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ instanceBaseUrl, allowPrivatePeerUrls, candidates, port, tailscale: { available, cliAvailable, suggestedBaseUrl } }`
- **401** — Session required to manage Bro Space
- **500** — Failed to detect addresses

### `POST /api/peers/agent/ack` — Acknowledge a staged pull or retention delete

Peer bearer only. A pull ACK (sha256/size matching the staged object) clears tracking rows and deletes staging; a delete ACK (`exists: false`, size 0/omitted) completes a pending delete. Mismatched receipts keep staging/delete pending (409).

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `key` | string | yes |  |
| `size` | integer | no | 0–9007199254740991 |
| `sha256` | string | no |  |
| `exists` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/agent/ack" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"string"}'
```

**Responses**

- **200** — `{ ok: true, verified: true, key, size, sha256 }` or `{ ok: true, verified: true, deleted: true, key }` (or `superseded: true` for a reclaimed delete)
- **400** — Validation error or invalid object key
- **401** — Unauthorized peer
- **404** — Staged object or pending delete not found
- **409** — Receipt size/sha256 mismatch or open recall delays delete
- **413** — JSON body exceeds the 64 KiB limit

### `POST /api/peers/agent/check` — Report on-disk object check results

Peer bearer only. Answers up to 500 pending object checks; ids not belonging to the peer or no longer pending are skipped. Finishes a waiting verification run once all its checks are answered.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `results` | object[] | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/agent/check" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"results":[]}'
```

**Responses**

- **200** — `{ ok: true, processed, completed: [verifyRunId] }`
- **400** — Validation error, duplicate id, key mismatch or invalid JSON
- **401** — Unauthorized peer
- **413** — JSON body exceeds the 1 MiB limit
- **500** — Check report failed

### `POST /api/peers/agent/disconnect` — Friend disconnect notice

Peer bearer only. Marks the friend revoked/disconnected and records the time. Bodyless.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/agent/disconnect" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — `{ ok: true, peerId, serverTime }`
- **401** — Unauthorized peer

### `POST /api/peers/agent/inventory` — Report the objects the friend holds for us

Peer bearer only. Replaces the previous inventory report (up to 20 000 objects).

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `objects` | object[] | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/agent/inventory" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"objects":[]}'
```

**Responses**

- **200** — `{ ok: true, count }`
- **400** — Validation error or invalid JSON
- **401** — Unauthorized peer
- **413** — JSON body exceeds the 4 MiB limit
- **500** — Inventory report failed

### `GET /api/peers/agent/pending` — Download a staged object for the peer

Peer bearer only. Streams the staged body for `?key=…`.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `key` | query | string | yes | Staged object key |

**Example**

```bash
curl -sS "$LB_URL/api/peers/agent/pending?key=<key>" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — Raw staged object bytes (`application/octet-stream`)
- **400** — `key` query parameter is required
- **401** — Unauthorized peer
- **404** — Object not found in staging

### `GET /api/peers/agent/ping` — Peer presence and clock

Peer bearer only. Soft presence ping; returns server time, store status and rotation hints.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Example**

```bash
curl -sS "$LB_URL/api/peers/agent/ping" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — `{ ok: true, peerId, serverTime, storeLimitBytes, acceptBackups, storedBytes, ...rotationHint }`
- **401** — Unauthorized peer

### `POST /api/peers/agent/ping` — Peer status report

Peer bearer only. Records the friend's usage/quota, pending work counts, last sync/error, app version and feature list (e.g. `["object-check"]`), then answers like GET ping.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `usedBytes` | integer | no | 0–1000000000000000 |
| `quotaBytes` | integer | no | 0–1000000000000000 |
| `pendingPulls` | integer | no | 0–1000000 |
| `pendingRecalls` | integer | no | 0–1000000 |
| `lastSyncAt` | string \| null | no | max 64 chars |
| `lastError` | string \| null | no | max 4000 chars |
| `appVersion` | string \| null | no | max 64 chars |
| `features` | string[] | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/agent/ping" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

**Responses**

- **200** — `{ ok: true, peerId, serverTime, storeLimitBytes, acceptBackups, storedBytes, ...rotationHint }`
- **400** — Validation error
- **401** — Unauthorized peer
- **413** — JSON body exceeds the 4 KiB limit

### `PUT /api/peers/agent/recall/{id}` — Upload recall ciphertext for an open recall

Peer bearer only. Raw body upload; large artifacts can be sent in chunks with `?chunk=N&chunks=M&total=bytes` (each chunk ≤ the advertised max), a plain body is accepted too.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `id` | path | string | yes | Recall id |
| `chunk` | query | integer | no | 0-based chunk index (chunked mode) |
| `chunks` | query | integer | no | Total chunk count (chunked mode) |
| `total` | query | integer | no | Total artifact bytes (chunked mode) |

**Body:** raw `application/octet-stream` (required)

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/peers/agent/recall/<id>" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @file.bin
```

**Responses**

- **200** — `{ ok: true, recallId, size, sha256 }` or chunk acceptance result
- **400** — Invalid chunk parameters or upload error
- **401** — Unauthorized peer
- **404** — Recall not found or belongs to another peer
- **413** — Chunk exceeds the limit or upload exceeds quota
- **429** — Per-peer lock queue is full

### `GET /api/peers/agent/work` — Pending mailbox work for the peer

Peer bearer only. Lists staged pulls, open recalls, retention deletes, pending object checks, inventory request flag and store limits.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Example**

```bash
curl -sS "$LB_URL/api/peers/agent/work" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — `{ peerId, quotaBytes, usedBytes, stagedBytes, storeLimitBytes, acceptBackups, storedBytes, pulls, recalls, deletes, checks, recallChunkMaxBytes, inventory, serverTime, ...rotationHint }`
- **401** — Unauthorized peer

### `GET /api/peers/inventory` — Friend inventory of our objects

Browser session only. What the friend last reported holding for us, with request/report timestamps and pending flag.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `peerId` | query | string | yes | Peer id |

**Example**

```bash
curl -sS "$LB_URL/api/peers/inventory?peerId=<peerId>" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — `{ requestedAt, reportedAt, pending, objects: [{ key, size, mtime }] }`
- **400** — `peerId` is required
- **401** — Session required to manage Bro Space
- **404** — Peer not found

### `POST /api/peers/pair` — Complete a peer pairing (public)

Public, authenticated by the invite `code` + `secret`. Called by the accepting LazyBackup or LazyBro (no session). Rate limited per client.

**Access:** `public` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `code` | string | yes |  |
| `secret` | string | yes |  |
| `acceptor` | object | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/pair" \
  -H "Content-Type: application/json" \
  -d '{"code":"string","secret":"string","acceptor":{"peerId":"string","label":"string","inboundToken":"string","quotaBytes":0}}'
```

**Responses**

- **200** — Pairing result with the accepted peer details (inviter side)
- **400** — Invalid pairing request or pairing failed
- **413** — JSON body exceeds the 64 KiB limit
- **429** — Too many pairing attempts

### `POST /api/peers/recall` — Recall an object from a friend

Browser session only. Creates a recall and waits up to `waitMs` (default 15 min, max 1 h); answers 202 while still waiting. If the object is still in local staging it answers `{ status: "staged" }`.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `peerId` | string | yes |  |
| `objectKey` | string | yes |  |
| `historyId` | string | no |  |
| `waitMs` | integer | no | ≤ 3600000 |
| `retry` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/recall" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"peerId":"string","objectKey":"string"}'
```

**Responses**

- **200** — `{ status: "staged", message, peerId, objectKey }` or `{ status: "ready", recallId, localPath, tempDir }`
- **202** — `{ status: "waiting", recallId, message, peerId, objectKey }`
- **400** — Recall blocked/failed or validation error
- **401** — Unauthorized
- **404** — Peer not found or not active
- **413** — JSON body exceeds the 64 KiB limit
- **500** — Recall failed

### `GET /api/peers/store` — List or download objects from the peer store

Peer bearer (`lbpeer_…`) only; middleware is skipped for this path and the route authenticates the token. Without `key`: lists objects under `prefix` (optionally paged with `limit`/`cursor`). With `key`: streams that object as `application/octet-stream`.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `prefix` | query | string | no | Key prefix filter (list mode) |
| `limit` | query | integer | no | Page size (list mode) |
| `cursor` | query | string | no | Opaque cursor from `nextCursor` (list mode) |
| `key` | query | string | no | Object key to download (object mode) |

**Example**

```bash
curl -sS "$LB_URL/api/peers/store" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — List mode (`application/json`): `{ peerId, quotaBytes, usedBytes, storeLimitBytes, acceptBackups, objects, nextCursor }`. Object mode (`?key=`): raw object bytes as `application/octet-stream`
- **400** — Invalid key or listing error
- **401** — Unauthorized peer
- **404** — Object not found

### `PUT /api/peers/store` — Upload an object to the peer store

Peer bearer only. Raw object body in `PUT ?key=…`. Honors `X-Lazybro-Create-Only: 1` (409 if the key exists) and `X-Lazybro-Sha256` (422 on mismatch, nothing stored). Refused with 403 while the owner paused backups. LazyBro peers may only write the `v1/f/…` and `v1/k/…` layout.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `key` | query | string | yes | Object key |
| `x-lazybro-create-only` | header | string | no | Set to `1` to refuse overwriting an existing key (409) |
| `x-lazybro-sha256` | header | string | no | Expected SHA-256 of the body (64 hex chars); mismatch is 422 |

**Body:** raw `application/octet-stream` (required)

**Example**

```bash
curl -sS -X PUT "$LB_URL/api/peers/store?key=<key>" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @file.bin
```

**Responses**

- **200** — `{ key, size, usedBytes, sha256 }`
- **400** — Missing/invalid key or header, Content-Length mismatch or empty body
- **401** — Unauthorized peer
- **403** — Owner paused backups
- **409** — Create-only key already exists
- **413** — Quota/object limit exceeded or disk full
- **422** — SHA-256 mismatch
- **429** — Per-peer lock queue is full

### `DELETE /api/peers/store` — Delete an object from the peer store

Peer bearer only. Deletes `?key=…` and prunes empty folders.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Parameters**

| Name | In | Type | Required | Description |
|------|----|------|----------|-------------|
| `key` | query | string | yes | Object key |

**Example**

```bash
curl -sS -X DELETE "$LB_URL/api/peers/store?key=<key>" \
  -H "Authorization: Bearer $LB_PEER_TOKEN"
```

**Responses**

- **200** — `{ usedBytes }`
- **400** — Missing key or invalid object key
- **401** — Unauthorized peer
- **429** — Per-peer lock queue is full

### `POST /api/peers/store/check` — Check stored objects on disk (direct transport)

Peer bearer only. Checks up to 100 keys in the caller's namespace; `hash: true` computes SHA-256 too. Synchronous, does not take the per-peer write lock.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `keys` | string[] | yes |  |
| `hash` | boolean | no |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/store/check" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"keys":[]}'
```

**Responses**

- **200** — `{ results: [{ key, exists, size?, sha256?, error? }] }`
- **400** — Invalid object key, JSON or validation error
- **401** — Unauthorized peer
- **413** — JSON body exceeds the 256 KiB limit
- **500** — Check failed

### `POST /api/peers/store/delete` — Batch delete peer store objects

Peer bearer only. Idempotent batch delete of 1–500 keys; a bad key leaves the namespace untouched.

**Access:** `peer` · **MCP:** none — Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).

**Body** (required, `application/json`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `keys` | string[] | yes |  |

**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/store/delete" \
  -H "Authorization: Bearer $LB_PEER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"keys":[]}'
```

**Responses**

- **200** — `{ deleted: number, usedBytes }`
- **400** — Validation error or invalid object key
- **401** — Unauthorized peer
- **413** — JSON body exceeds the 512 KiB limit
- **429** — Per-peer lock queue is full

### `GET /api/peers/suggested-quota` — Suggested invite quota

Quota hint for the invite wizard based on enabled backups' latest successful sizes and retention. Allowed for Bearer read tokens.

**Access:** `read` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Example**

```bash
curl -sS "$LB_URL/api/peers/suggested-quota" \
  -H "Authorization: Bearer $LB_TOKEN"
```

**Responses**

- **200** — `{ suggestedGb, basisBytes, configsCounted }`
- **401** — Unauthorized
- **500** — Failed to compute suggested quota

### `GET /api/peers/tailscale` — Tailscale status

Browser session only. Detects Tailscale without bundling it and returns the saved instance base URL.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Example**

```bash
curl -sS "$LB_URL/api/peers/tailscale" \
  -b "lb_session=$LB_SESSION"
```

**Responses**

- **200** — Tailscale status (`available`, `cliAvailable`, `suggestedBaseUrl`, …) plus `instanceBaseUrl`
- **401** — Session required to manage Tailscale helpers
- **500** — Failed to read Tailscale

### `POST /api/peers/tailscale` — Use Tailscale URL or join with an auth key

Browser session only. `useSuggestedUrl` saves the detected Tailscale URL; `join` runs Tailscale with the provided auth key and optionally saves the suggested URL.

**Access:** `session` · **MCP:** none — Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.

**Body** (required, `application/json`)

**Option 1: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |


**Option 2: object**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `action` | string | yes |  |
| `authKey` | string | yes | min 10 chars |
| `setInstanceUrl` | boolean | no | default: `true` |


**Example**

```bash
curl -sS -X POST "$LB_URL/api/peers/tailscale" \
  -b "lb_session=$LB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"action":"string"}'
```

**Responses**

- **200** — `{ instanceBaseUrl, status }` or `{ ...result, instanceBaseUrl }`
- **400** — Validation error, no Tailscale IP/DNS yet, or action failed
- **401** — Session required to manage Tailscale helpers

import { z } from 'zod'
import type { ApiOperation } from '../types'
import {
  auditQuerySchema,
  createApiTokenSchema,
  loginSchema,
  passwordSchema,
  setupSchema,
  webauthnLoginVerifySchema,
  webauthnRegisterVerifySchema,
  webauthnStepUpVerifySchema,
} from '@/lib/auth/schemas'
import { encryptionPostSchema } from '@/lib/crypto/schemas'
import { recoveryPostSchema, recoveryUploadQuerySchema } from '@/lib/recovery/schemas'

const AUTH_BROWSER_ONLY =
  'Browser session only: sign-in, passkeys and first-run setup are interactive and need the session cookie; MCP authenticates with its own API token.'

export const authOperations: ApiOperation[] = [
  {
    method: 'GET',
    path: '/api/auth/status',
    tag: 'Auth',
    summary: 'Auth status',
    description:
      'Public. Reports whether the instance is locked, whether the caller is authenticated, and which login methods exist.',
    access: 'public',
    responses: {
      200: {
        description:
          '{ authEnabled, authSetupCompleted, authenticated, hasPassword, hasPasskeys, passkeyCount, recoveryAvailable }',
        example: {
          authEnabled: true,
          authSetupCompleted: true,
          authenticated: false,
          hasPassword: true,
          hasPasskeys: true,
          passkeyCount: 1,
          recoveryAvailable: false,
        },
      },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/login',
    tag: 'Auth',
    summary: 'Sign in with the app password',
    description:
      'Public. Verifies the password and sets the `lb_session` cookie. Rate limited per client.',
    access: 'public',
    body: loginSchema,
    example: { password: 'correct horse battery staple' },
    responses: {
      200: { description: '`{ ok: true }` with the session cookie' },
      400: { description: 'Login not enabled, validation error or non-JSON body (415)' },
      401: { description: 'Invalid password' },
      429: { description: 'Too many attempts; `Retry-After` header' },
      415: { description: 'Content-Type must be application/json' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/setup',
    tag: 'Auth',
    summary: 'First-run password setup or skip',
    description:
      'Public. Only when no password or passkey is configured yet. Either sets the first app password (and signs in) or skips setup.',
    access: 'public',
    body: setupSchema,
    example: { password: 'correct horse battery staple' },
    responses: {
      200: { description: '`{ ok: true, skipped }`; sets the session cookie when a password was set' },
      400: { description: 'Already configured, weak password or validation error' },
      415: { description: 'Content-Type must be application/json' },
      429: { description: 'Too many attempts' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/logout',
    tag: 'Auth',
    summary: 'Sign out',
    description: 'Clears the session cookie for the current browser session.',
    access: 'session',
    responses: {
      200: { description: '`{ ok: true }` and cleared `lb_session` cookie' },
      401: { description: 'Unauthorized' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/password',
    tag: 'Auth',
    summary: 'Set, change or remove the app password',
    description:
      'Cookie session only. Changing the password bumps the session epoch; optionally revokes all API tokens. Removing the password requires a browser session and keeps the instance locked if passkeys remain.',
    access: 'session',
    body: passwordSchema,
    example: {
      action: 'change',
      currentPassword: 'old password',
      password: 'new correct horse battery staple',
      revokeApiTokens: false,
    },
    responses: {
      200: { description: '`{ ok: true, authEnabled, revokedApiTokens? }`; refreshes the cookie' },
      400: { description: 'Already set / not configured, weak password or validation error' },
      401: { description: 'Unauthorized or wrong current password' },
      415: { description: 'Content-Type must be application/json' },
      429: { description: 'Too many attempts' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'GET',
    path: '/api/auth/webauthn/login',
    tag: 'Auth',
    summary: 'Passkey login options',
    description: 'Public. Returns WebAuthn authentication options.',
    access: 'public',
    responses: {
      200: { description: 'WebAuthn request options' },
      400: { description: 'Passkeys are not configured or options could not be built' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/webauthn/login',
    tag: 'Auth',
    summary: 'Verify passkey login',
    description:
      'Public. Verifies the WebAuthn assertion and sets the session cookie. Rate limited.',
    access: 'public',
    body: webauthnLoginVerifySchema,
    responses: {
      200: { description: '`{ ok: true }` with the session cookie' },
      400: { description: 'Validation error' },
      401: { description: 'Passkey verification failed' },
      429: { description: 'Too many attempts' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'GET',
    path: '/api/auth/webauthn/register',
    tag: 'Auth',
    summary: 'Passkey registration options',
    description: 'Browser session only (locked instance). Returns WebAuthn creation options.',
    access: 'session',
    responses: {
      200: { description: 'WebAuthn creation options' },
      400: { description: 'Options could not be built' },
      401: { description: 'Locked session required' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/webauthn/register',
    tag: 'Auth',
    summary: 'Register a passkey',
    description:
      'Browser session only. Needs fresh step-up proof (current password or `stepUpToken`).',
    access: 'session',
    body: webauthnRegisterVerifySchema,
    responses: {
      201: { description: '`{ passkey }`; refreshes the session cookie' },
      400: { description: 'Validation error or registration failed' },
      401: { description: 'Locked session required' },
      429: { description: 'Too many attempts' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'GET',
    path: '/api/auth/webauthn/credentials',
    tag: 'Auth',
    summary: 'List passkeys',
    description: 'Browser session only. Lists registered passkeys (metadata only).',
    access: 'session',
    responses: {
      200: { description: '`{ passkeys }`' },
      401: { description: 'Session required' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'DELETE',
    path: '/api/auth/webauthn/credentials',
    tag: 'Auth',
    summary: 'Delete a passkey',
    description:
      'Browser session only. Refuses to remove the last passkey while no password is set.',
    access: 'session',
    query: {
      id: { description: 'Passkey id', schema: z.string().min(1), required: true },
    },
    responses: {
      200: { description: '`{ ok: true }`' },
      400: { description: 'Missing id or cannot remove the last passkey' },
      401: { description: 'Session required' },
      404: { description: 'Passkey not found' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'GET',
    path: '/api/auth/webauthn/step-up',
    tag: 'Auth',
    summary: 'Passkey step-up options',
    description: 'Browser session only. Returns WebAuthn options for a fresh step-up check.',
    access: 'session',
    responses: {
      200: { description: 'WebAuthn request options' },
      400: { description: 'Options could not be built' },
      401: { description: 'Session required' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },
  {
    method: 'POST',
    path: '/api/auth/webauthn/step-up',
    tag: 'Auth',
    summary: 'Verify passkey step-up',
    description:
      'Browser session only. Verifies a passkey assertion and returns a short-lived `stepUpToken` for sensitive operations.',
    access: 'session',
    body: webauthnStepUpVerifySchema,
    responses: {
      200: { description: '`{ stepUpToken, expiresInSeconds }`' },
      400: { description: 'Validation error' },
      401: { description: 'Passkey verification failed' },
      429: { description: 'Too many attempts' },
    },
    mcp: { none: AUTH_BROWSER_ONLY },
  },

  {
    method: 'GET',
    path: '/api/api-tokens',
    tag: 'API tokens',
    summary: 'List API tokens',
    description: 'Browser session only. Never returns plaintext or token hashes.',
    access: 'session',
    query: {
      includeRevoked: {
        description: 'Set to `1` to include revoked tokens',
        schema: z.enum(['1']),
      },
    },
    responses: {
      200: {
        description: 'Array of `{ id, name, tokenPrefix, permissions, createdAt, lastUsedAt, revokedAt }`',
      },
      401: { description: 'Session required' },
    },
    mcp: {
      none: 'API tokens are managed in the browser session only; a token cannot mint or revoke tokens.',
    },
  },
  {
    method: 'POST',
    path: '/api/api-tokens',
    tag: 'API tokens',
    summary: 'Create an API token',
    description:
      'Browser session only, locked instance, plus fresh step-up (current password or `stepUpToken`). The plaintext token is returned once.',
    access: 'session',
    body: createApiTokenSchema,
    example: {
      name: 'sync-agent',
      permissions: ['read_only'],
      currentPassword: 'correct horse battery staple',
    },
    responses: {
      201: {
        description:
          '`{ id, name, tokenPrefix, permissions, createdAt, lastUsedAt, revokedAt, token }` where `token` is the plaintext `lb_…` value',
      },
      400: { description: 'Validation error, unknown permission or `read_only` + `remote_exec`' },
      401: { description: 'Session required or step-up failed' },
      403: { description: 'Instance is not locked or step-up refused' },
      429: { description: 'Rate limited step-up' },
    },
    mcp: {
      none: 'API tokens are managed in the browser session only; a token cannot mint or revoke tokens.',
    },
  },
  {
    method: 'DELETE',
    path: '/api/api-tokens/{id}',
    tag: 'API tokens',
    summary: 'Revoke an API token',
    description: 'Browser session only. Revocation is immediate and permanent.',
    access: 'session',
    responses: {
      200: { description: 'Revoked token row (public fields)' },
      401: { description: 'Session required' },
      404: { description: 'Token not found or already revoked' },
    },
    mcp: {
      none: 'API tokens are managed in the browser session only; a token cannot mint or revoke tokens.',
    },
  },

  {
    method: 'GET',
    path: '/api/audit',
    tag: 'Audit',
    summary: 'List audit log entries',
    description:
      'Browser session only (Bearer tokens get 403). Newest first, cursor paginated over `(createdAt desc, id desc)`.',
    access: 'session',
    query: {
      cursor: { description: 'Opaque cursor from the previous page', schema: auditQuerySchema.shape.cursor },
      limit: {
        description: 'Page size (1–200, default 50)',
        schema: auditQuerySchema.shape.limit,
      },
      action: { description: 'Exact action filter', schema: auditQuerySchema.shape.action },
      tokenId: { description: 'Exact token id filter', schema: auditQuerySchema.shape.tokenId },
    },
    responses: {
      200: {
        description:
          '`{ entries: [{ id, tokenId, tokenName, action, detail, ok, createdAt }], nextCursor, actions }`',
      },
      400: { description: 'Validation error or invalid cursor' },
      401: { description: 'Session required' },
      403: { description: 'Bearer API token refused' },
    },
    mcp: { none: 'The audit log is browser-session only; API tokens cannot read it.' },
  },

  {
    method: 'GET',
    path: '/api/encryption',
    tag: 'Encryption',
    summary: 'Encryption vault status',
    description:
      'Browser session only. Lists age keys and recovery recipients (never private identities) and reports whether an export acknowledgement is needed.',
    access: 'session',
    responses: {
      200: {
        description:
          '`{ configured, recipient, activeKeyId, keys, recoveryRecipients, needsExportAck, encryptionInUse }`',
      },
      401: { description: 'Session required' },
    },
    mcp: { none: 'Age vault management needs a locked browser session with step-up.' },
  },
  {
    method: 'POST',
    path: '/api/encryption',
    tag: 'Encryption',
    summary: 'Manage the age encryption vault',
    description:
      'Browser session only. Discriminated by `action`; sensitive actions require fresh step-up proof. `deleteKey` and `clear` are refused with 409 while stored encrypted runs may need the key; `deleteKey` accepts `force: true` to delete it anyway.',
    access: 'session',
    body: encryptionPostSchema,
    example: { action: 'generate', label: 'primary key' },
    responses: {
      200: { description: 'Action result (`reveal`/`exportPassphrase` return material; others return `{ key }` / `{ recipient }` / `{ ok: true }`)' },
      201: { description: 'Created key or recovery recipient' },
      400: { description: 'Validation error or invalid key material' },
      401: { description: 'Session required or step-up failed' },
      403: { description: 'Step-up refusal' },
      404: { description: 'Key not found' },
      409: { description: 'Stored encrypted runs may need the key: `{ error, backups: [{ configId, name, runs, latestRun }] }`' },
      429: { description: 'Rate limited step-up' },
    },
    mcp: { none: 'Age vault management needs a locked browser session with step-up.' },
  },

  {
    method: 'GET',
    path: '/api/recovery',
    tag: 'Recovery',
    summary: 'Recovery state',
    description:
      'Browser session only. Shows whether this is a fresh instance, the paired friend, inventory candidates, any running/ready archive transfer (upload, S3, SSH or friend, with progress) and any staged restore.',
    access: 'session',
    responses: {
      200: {
        description:
          '`{ fresh, hasBackupConfigs, peer, inventory, candidates, fetchJob, staged }` (`Cache-Control: no-store`); `fetchJob` includes `source`, `status` (`requesting|waiting|downloading|ready|failed`), `bytesDownloaded`, `totalBytes`, `encrypted` and `friendStatus`',
      },
      400: { description: 'Recovery error' },
      401: { description: 'Session required' },
    },
    mcp: { none: 'Disaster recovery is a browser-session flow (`/recover`).' },
  },
  {
    method: 'POST',
    path: '/api/recovery',
    tag: 'Recovery',
    summary: 'Run a recovery action',
    description:
      'Browser session only. Discriminated by `action`: import a recovery kit, request the friend inventory, fetch an instance archive from the friend, list archives in S3/SSH storage (`listS3`, `listSsh` with connection fields typed in memory and never saved), start a background download (`downloadS3`, `downloadSsh`), cancel the active transfer (`cancel`), discard a ready/failed archive (`discard`) or stage the ready archive for the next restart (`stage`; passphrase is required only for `.age` archives). Archive actions need a fresh install (no backup configs, at most one friend).',
    access: 'session',
    body: recoveryPostSchema,
    responses: {
      200: {
        description:
          'Action result (no-store): `{ imported }`, `{ requested }`, `{ job }`, `{ candidates }`, `{ cancelled }`, `{ discarded }` or `{ staged }`',
      },
      400: { description: 'Validation error or recovery error' },
      401: { description: 'Session required' },
      409: { description: 'Not a fresh install, or another transfer/stage is not available' },
    },
    mcp: { none: 'Disaster recovery is a browser-session flow (`/recover`).' },
  },
  {
    method: 'POST',
    path: '/api/recovery/upload',
    tag: 'Recovery',
    summary: 'Upload an instance archive',
    description:
      'Browser session only (excluded from the auth middleware so large bodies stream). Raw archive body in `POST ?name=<file>.tar.gz[.age]`, `Content-Type: application/octet-stream`, same-origin. Streams to the recovery temp dir after a free-space check, never buffered; creates the ready recovery job. Needs a fresh install. Refuses files that are not `.tar.gz` or `.tar.gz.age`.',
    access: 'session',
    query: {
      name: {
        description: 'Archive file name (must end in `.tar.gz` or `.tar.gz.age`)',
        schema: recoveryUploadQuerySchema.shape.name,
        required: true,
      },
    },
    bodyContentType: 'application/octet-stream',
    bodyRequired: true,
    responses: {
      200: { description: '`{ job }` (the ready archive; no-store)' },
      400: { description: 'Invalid name or empty/incomplete upload' },
      401: { description: 'Session required' },
      403: { description: 'Cross-site request blocked' },
      409: { description: 'Not a fresh install, or another transfer is running' },
      413: { description: 'Archive larger than announced' },
      415: { description: 'Content-Type must be application/octet-stream' },
      507: { description: 'Not enough free disk space on this host' },
    },
    mcp: { none: 'Disaster recovery is a browser-session flow (`/recover`).' },
  },
]

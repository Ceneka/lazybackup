import { z } from 'zod'
import type { ApiOperation } from '../types'
import {
  notificationTestBodySchema,
  settingsBodySchema,
} from '@/lib/settings/schemas'
import {
  notificationChannelCreateSchema,
  notificationChannelTestSchema,
  notificationChannelUpdateSchema,
} from '@/lib/notify/channel-schema'


export const systemOperations: ApiOperation[] = [
  {
    method: 'GET',
    path: '/api/health',
    tag: 'System',
    summary: 'Liveness check',
    description: 'Public Docker/compose healthcheck; verifies that startup finished and SQLite answers `SELECT 1`. No inventory data and no error details (see the server log).',
    access: 'public',
    responses: {
      200: { description: '`{ status: "healthy", timestamp }`' },
      503: { description: 'Startup failed or the database is not readable: `{ status: "unhealthy", error, timestamp }` with a generic `error`' },
    },
    mcp: { none: 'Public liveness probe; use get_status for operator health.' },
  },
  {
    method: 'GET',
    path: '/api/status',
    tag: 'Status',
    summary: 'Operator status and safety posture',
    description:
      'Aggregated safety checks: auth, age key export and recovery recipients, alert channel (failure webhook or success ping), backups with only one restore point, copies on the same machine as the source (network filesystems exempt), instance backup placement, restore proof per backup in the last 90 days, latest failed runs (including linked copies), overdue schedules, restore tests, dedup verification, servers, disk and updates/advisories. Allowed for `read_only` tokens.',
    access: 'read',
    responses: {
      200: {
        description:
          '`{ generatedAt, timezone, queuedRuns, summary, auth, encryption, instanceBackup, notifications, apiTokens, backups, restores, restoreTests, dedupVerify, servers, cookieSecure, disk, update, checks }`; `notifications` includes `failureWebhookConfigured` and `successPingConfigured`.',
        example: {
          generatedAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          queuedRuns: [],
          summary: { overall: 'ok', headline: 'Looking good', criticalCount: 0, warnCount: 0, okCount: 4, infoCount: 0 },
          auth: { authEnabled: true, hasPassword: true, hasPasskeys: false, passkeyCount: 0 },
          notifications: { failureWebhookConfigured: true, successPingConfigured: false },
          backups: { total: 3, enabled: 3, encryptedOrPeerCount: 1, failedLast24h: 0, overdueSchedules: [] },
          restores: { lastSuccess: null },
          update: { available: false, latest: '0.10.0', htmlUrl: null, current: '0.10.0', advisories: [] },
          checks: [],
        },
      },
      401: { description: 'Unauthorized' },
      500: { description: 'Failed to load status' },
    },
    mcp: { tool: 'get_status' },
  },
  {
    method: 'GET',
    path: '/api/dashboard',
    tag: 'Dashboard',
    summary: 'Dashboard summary',
    description:
      'Counts, status breakdown, success rate, storage bytes, daily chart, recent history, last failure/success and upcoming runs for `days` (default 30, 1–365).',
    access: 'read',
    query: {
      days: { description: 'Window in days (1–365, default 30)', schema: z.number().int().min(1).max(365) },
    },
    responses: {
      200: {
        description:
          '`{ days, since, servers, s3Profiles, gitRepos, backups, enabledBackups, serverList, s3ProfileList, backupList, statusCounts, totalRuns, successRate, waitingDelivery, deliveredSuccess, transferredBytes, reportedBackupBytes, avgBackupBytes, daily, recentHistory, lastFailure, lastSuccess, timezone, upcomingBackups }`',
      },
      500: { description: 'Failed to fetch dashboard data' },
    },
    mcp: { tool: 'get_dashboard' },
  },
  {
    method: 'GET',
    path: '/api/dashboard/storage',
    tag: 'Dashboard',
    summary: 'Local storage totals',
    description:
      'Cached walk of `BACKUP_STORAGE_PATH` (free/total bytes, file counts, per-backup usage) plus storage-root info.',
    access: 'read',
    responses: {
      200: { description: 'Cached storage stats (root free/total bytes, totals, per-backup entries)' },
      500: { description: 'Failed to fetch storage stats' },
    },
    mcp: { tool: 'get_storage' },
  },
  {
    method: 'GET',
    path: '/api/settings',
    tag: 'Settings',
    summary: 'List settings',
    description:
      'Key/value settings with auth/age secrets stripped and masked URLs/webhooks. Bearer callers get the same safe view (`redactSettingsForBearer`).',
    access: 'read',
    responses: {
      200: { description: 'Object mapping setting keys to string values (sensitive keys omitted)' },
      500: { description: 'Failed to fetch settings' },
    },
    mcp: { tool: 'get_settings' },
  },
  {
    method: 'POST',
    path: '/api/settings',
    tag: 'Settings',
    summary: 'Write one setting or a batch',
    description:
      'Writes `{ key, value }` (201 when new, 200 when updated) or `{ settings: { key: value, … } }` atomically. Validates known keys (timezone, retention, verify intervals, webhook URLs/methods, public URL/instance name, warning alerts, concurrency, retries). Auth/secret keys are refused with 403. Changing the timezone restarts the scheduler.',
    access: 'write',
    body: settingsBodySchema,
    example: { key: 'timezone', value: 'Europe/Madrid' },
    responses: {
      200: { description: '`{ key, value }` or `{ settings }` for a batch' },
      201: { description: 'New setting `{ key, value }`' },
      400: { description: 'Validation error or invalid value' },
      403: { description: 'Sensitive auth key or `read_only` token' },
      500: { description: 'Failed to save setting' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'DELETE',
    path: '/api/settings',
    tag: 'Settings',
    summary: 'Delete a setting',
    description: 'Removes a non-sensitive setting by `?key=`. Refuses auth/secret keys with 403.',
    access: 'write',
    query: {
      key: { description: 'Setting key to delete', schema: z.string().min(1), required: true },
    },
    responses: {
      200: { description: '`{ success: true }`' },
      400: { description: '`key` query parameter is required' },
      403: { description: 'Sensitive auth key or `read_only` token' },
      500: { description: 'Failed to delete setting' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'GET',
    path: '/api/settings/channels',
    tag: 'Settings',
    summary: 'List extra notification channels',
    description:
      'Webhook and email (SMTP) channels beyond the main webhook. Email passwords are never returned (`hasPassword` instead). Allowed for `read_only` tokens.',
    access: 'read',
    responses: {
      200: { description: 'Array of channels with parsed `config`, `events`, `enabled`, `hasPassword`, `lastError` and `lastSentAt`' },
      500: { description: 'Failed to list notification channels' },
    },
    mcp: { tool: 'get_notification_channels' },
  },
  {
    method: 'POST',
    path: '/api/settings/channels',
    tag: 'Settings',
    summary: 'Create a notification channel',
    description:
      'Creates a webhook or email channel. Webhook URLs, headers and bodies support tags; email needs SMTP host, port, TLS mode, from and to (optional user/password). `events` defaults to every failure event (warning is opt-in).',
    access: 'write',
    body: notificationChannelCreateSchema,
    example: {
      name: 'Ops email',
      type: 'email',
      enabled: true,
      config: { host: 'smtp.example.com', port: 587, tls: 'starttls', from: 'backup@example.com', to: ['ops@example.com'] },
      events: ['backup.failed', 'restore.failed'],
    },
    responses: {
      201: { description: 'Created channel (email password redacted)' },
      400: { description: 'Validation error' },
      500: { description: 'Failed to create notification channel' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'GET',
    path: '/api/settings/channels/{id}',
    tag: 'Settings',
    summary: 'Get a notification channel',
    description: 'One channel with its parsed config and events; the email password is never returned.',
    access: 'read',
    params: { id: 'Notification channel id' },
    responses: {
      200: { description: 'Channel view (email password redacted)' },
      404: { description: 'Notification channel not found' },
      500: { description: 'Failed to fetch notification channel' },
    },
    mcp: { none: 'Channels are returned redacted by get_notification_channels; there is no single-channel MCP tool.' },
  },
  {
    method: 'PUT',
    path: '/api/settings/channels/{id}',
    tag: 'Settings',
    summary: 'Update a notification channel',
    description:
      'Partial merge: omitted keys keep the stored value, `null` clears. For email, a blank/omitted password keeps the stored one; `null` clears it. Type cannot change.',
    access: 'write',
    params: { id: 'Notification channel id' },
    body: notificationChannelUpdateSchema,
    responses: {
      200: { description: 'Updated channel (email password redacted)' },
      400: { description: 'Validation error' },
      404: { description: 'Notification channel not found' },
      500: { description: 'Failed to update notification channel' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'DELETE',
    path: '/api/settings/channels/{id}',
    tag: 'Settings',
    summary: 'Delete a notification channel',
    description: 'Removes the channel and any undelivered outbox rows are dropped on the next resend pass.',
    access: 'write',
    params: { id: 'Notification channel id' },
    responses: {
      200: { description: '`{ success: true }`' },
      404: { description: 'Notification channel not found' },
      500: { description: 'Failed to delete notification channel' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'POST',
    path: '/api/settings/channels/test',
    tag: 'Settings',
    summary: 'Send a test for a channel config',
    description:
      'Sends a sample `backup.failed` message with the given type/config (optionally passing `id` to reuse a stored channel and its saved email password). Failures return the real reason (HTTP status, DNS, TLS, timeout, SMTP reply) with secrets scrubbed.',
    access: 'write',
    body: notificationChannelTestSchema,
    responses: {
      200: { description: '`{ success: true, message: "Test notification sent" }`' },
      400: { description: 'Validation error' },
      502: { description: 'Delivery failed; `error` holds the scrubbed reason' },
      500: { description: 'Failed to send test notification' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'POST',
    path: '/api/settings/channels/{id}/test',
    tag: 'Settings',
    summary: 'Send a test for a saved channel',
    description:
      'Sends a sample `backup.failed` message through the stored channel and records `lastError`/`lastSentAt`. Failures return the real scrubbed reason.',
    access: 'write',
    params: { id: 'Notification channel id' },
    responses: {
      200: { description: '`{ success: true, message: "Test notification sent" }`' },
      404: { description: 'Notification channel not found' },
      400: { description: 'Channel configuration is invalid' },
      502: { description: 'Delivery failed; `error` holds the scrubbed reason' },
      500: { description: 'Failed to send test notification' },
    },
    mcp: { none: 'Settings writes are not exposed over MCP; use the browser (Settings) or the REST API with a write token.' },
  },
  {
    method: 'GET',
    path: '/api/settings/export',
    tag: 'Settings',
    summary: 'Export non-secret configuration',
    description:
      'Browser session only. Downloads a non-secret `lazybackup-config.json` snapshot (auth/age secrets dropped, webhook headers masked, URLs reduced to scheme + host, bodies `***`).',
    access: 'session',
    responses: {
      200: {
        description: '`lazybackup-config.json` attachment (`Content-Disposition`), `Cache-Control: no-store`',
        contentType: 'application/json',
      },
      401: { description: 'Session required' },
      500: { description: 'Failed to export configuration' },
    },
    mcp: { none: 'Configuration export is browser-session only and includes instance metadata.' },
  },
  {
    method: 'POST',
    path: '/api/settings/maintenance',
    tag: 'Settings',
    summary: 'Run one history-maintenance pass',
    description:
      'Runs the janitor now (prune old history/restore/verify rows, trim logs, audit cleanup, tmp sweep, WAL checkpoint/VACUUM). Bodyless; write token needed (read_only tokens get 403).',
    access: 'write',
    responses: {
      200: { description: 'Maintenance result summary' },
      500: { description: 'Maintenance pass failed' },
    },
    mcp: { tool: 'run_maintenance' },
  },
  {
    method: 'POST',
    path: '/api/settings/webhook-test',
    tag: 'Settings',
    summary: 'Send a test failure webhook',
    description:
      'Browser session only (SSRF guard). Sends a sample `backup.failed` payload using the provided url/method/headers/body or the stored webhook settings; an omitted `url` falls back to the stored one.',
    access: 'session',
    body: notificationTestBodySchema,
    bodyRequired: false,
    example: { url: 'https://ntfy.example.com/lazybackup', method: 'POST', body: '{"title":"{{title}}","message":"{{message}}"}' },
    responses: {
      200: { description: '`{ success: true, message: "Test notification sent" }`' },
      400: { description: 'Invalid JSON, validation error, invalid headers/URL or empty URL' },
      401: { description: 'Session required' },
      500: { description: 'Failed to send test notification' },
      502: { description: 'Webhook request failed' },
    },
    mcp: { none: 'Webhook tests are browser-session only (SSRF guard).' },
  },
  {
    method: 'POST',
    path: '/api/settings/success-ping-test',
    tag: 'Settings',
    summary: 'Send a test success ping',
    description:
      'Browser session only (SSRF guard). Sends a sample `backup.succeeded` ping using the provided url/method/headers/body or the stored success ping settings; an omitted `url` falls back to the stored one.',
    access: 'session',
    body: notificationTestBodySchema,
    bodyRequired: false,
    example: { url: 'https://hc-ping.com/00000000-0000-0000-0000-000000000000', method: 'GET' },
    responses: {
      200: { description: '`{ success: true, message: "Success ping sent" }`' },
      400: { description: 'Invalid JSON, validation error, invalid headers/URL or empty URL' },
      401: { description: 'Session required' },
      500: { description: 'Failed to send success ping' },
      502: { description: 'Success ping request failed' },
    },
    mcp: { none: 'Webhook tests are browser-session only (SSRF guard).' },
  },
  {
    method: 'GET',
    path: '/api/events',
    tag: 'System',
    summary: 'Server-sent events stream',
    description:
      'SSE stream of `backup.started|finished`, `restore.started|finished` and throttled `run.progress` events; 25 s keepalive comments. Allowed for `read_only` tokens (GET).',
    access: 'read',
    responses: {
      200: {
        description: '`text/event-stream` with `event:`/`data:` JSON frames',
        contentType: 'text/event-stream',
      },
    },
    mcp: { none: 'MCP has no streaming transport; poll get_history/get_restore instead.' },
  },
  {
    method: 'GET',
    path: '/api/metrics',
    tag: 'System',
    summary: 'Prometheus metrics',
    description:
      'Prometheus text exposition (backup health, storage, dedup verification, restore tests, update/security gauges). DB-only scrape; a `read_only` token can scrape it.',
    access: 'read',
    responses: {
      200: { description: 'Prometheus text exposition format', contentType: 'text/plain' },
      401: { description: 'Unauthorized' },
      500: { description: 'Failed to load metrics' },
    },
    mcp: { none: 'Prometheus scrape endpoint; scrape it with a read_only token.' },
  },
  {
    method: 'GET',
    path: '/api/version',
    tag: 'System',
    summary: 'Update and security advisory check',
    description:
      'Browser session only. Running version vs latest GitHub release and affecting advisories (cached ~24 h). `refresh=1` forces a re-check at most once per 60 s.',
    access: 'session',
    query: {
      refresh: { description: 'Set to `1` to force a re-check (≥60 s old cache)', schema: z.enum(['1']) },
    },
    responses: {
      200: { description: '`{ current, latest, htmlUrl, updateAvailable, status, checkedAt, advisories }`' },
      401: { description: 'Session required' },
    },
    mcp: { none: 'Browser-session update check; get_status includes update and advisory info.' },
  },
  {
    method: 'POST',
    path: '/api/seed',
    tag: 'System',
    summary: 'Seed demo data (dev only)',
    description: 'Replaces app data with screenshot-friendly fixtures. Disabled in production (`NODE_ENV=production` returns 403).',
    access: 'write',
    responses: {
      201: { description: '`{ message: "Demo data seeded for screenshots", … }`' },
      403: { description: 'Seed is disabled in production' },
      500: { description: 'Failed to seed database' },
    },
    mcp: { none: 'Dev-only demo fixtures; disabled in production and not exposed over MCP.' },
  },
  {
    method: 'GET',
    path: '/api/scheduler',
    tag: 'System',
    summary: 'Whether this instance runs backups by itself',
    description:
      '`paused` is true on an instance recovered from a backup until someone resumes it; `startup.status` is `failed` when LazyBackup did not finish starting. Allowed for `read_only` tokens.',
    access: 'read',
    responses: {
      200: {
        description:
          '`{ paused, pause: { since, snapshotAt } | null, startup: { status, error, failedAt } }`',
      },
    },
    mcp: { none: 'get_status reports the same state in its checks (schedules-paused, startup-failed).' },
  },
  {
    method: 'POST',
    path: '/api/scheduler/resume',
    tag: 'System',
    summary: 'Resume schedules on a recovered instance',
    description:
      'Starts schedules, retries, catch-up, linked copies, verification and retention after a recovery. Only call it once the original instance is off: two instances with the same backups delete each other’s files. Harmless when nothing is paused (`resumed: false`).',
    access: 'write',
    body: z.object({ confirm: z.literal(true) }),
    responses: {
      200: { description: '`{ resumed, paused: false }`' },
      400: { description: 'Missing `confirm: true`' },
      409: { description: 'Startup failed; there is nothing to resume' },
      500: { description: 'Failed to resume schedules' },
    },
    mcp: { tool: 'resume_schedules' },
  },
  {
    method: 'POST',
    path: '/api/scheduler/restart',
    tag: 'System',
    summary: 'Restart the backup scheduler',
    description: 'Stops and re-initializes all cron jobs from the stored configs. Bodyless.',
    access: 'write',
    responses: {
      200: { description: '`{ success: true, message: "Scheduler restarted successfully" }`' },
      409: { description: 'Schedules are paused after a recovery, or startup failed' },
      500: { description: 'Failed to restart scheduler' },
    },
    mcp: { none: 'Internal scheduler maintenance endpoint; no MCP tool.' },
  },
  {
    method: 'GET',
    path: '/api/openapi.json',
    tag: 'System',
    summary: 'OpenAPI 3.1 specification',
    description:
      'This document, generated from the typed operation registry. Allowed for `read_only` tokens (GET); the route is behind the normal auth gate and is not a public path. The MCP endpoint `/mcp` (Streamable HTTP, Bearer auth) is documented in prose in `docs/api.md` and `docs/mcp.md`.',
    access: 'read',
    responses: {
      200: { description: 'OpenAPI 3.1.0 JSON document', contentType: 'application/json' },
    },
    mcp: { none: 'The OpenAPI document is served over HTTP; MCP clients should call the typed tools directly (see get_backup_schema for the backup config shape).' },
  },
]


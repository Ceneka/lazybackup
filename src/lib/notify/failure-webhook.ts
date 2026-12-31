import { pinnedFetch } from '@/lib/net/pinned-fetch';
import {
  isForbiddenRequestHeader,
  validateHttpUrl,
  webhookUrlPolicy,
} from '@/lib/net/url-guard';
import {
  type WebhookHttpMethod,
  type WebhookTagKey,
} from '@/lib/notify/presets';
import {
  formatRestoreTarget,
  type RestoreTargetSummary,
} from '@/lib/backup/restore-target-summary';

export const FAILURE_WEBHOOK_URL_KEY = 'failureWebhookUrl';
export const FAILURE_WEBHOOK_METHOD_KEY = 'failureWebhookMethod';
export const FAILURE_WEBHOOK_HEADERS_KEY = 'failureWebhookHeaders';
export const FAILURE_WEBHOOK_BODY_KEY = 'failureWebhookBody';

export const WEBHOOK_TIMEOUT_MS = 5_000;

import type { FailureEventType } from '@/lib/notify/events';

export type BackupWebhookEvent = FailureEventType | 'backup.warning';

export type NotificationContextFields = {
  /** Source server name, or "This host". */
  serverName?: string | null;
  /** Readable source description (never secrets). */
  source?: string | null;
  /** Readable destination description (never secrets). */
  destination?: string | null;
  /** Link to the run or backup page; empty when no public URL is known. */
  url?: string | null;
  /** Instance name setting (defaults to "LazyBackup"). */
  instanceName?: string | null;
};

export type BackupFailedPayload = {
  event: BackupWebhookEvent;
  backupName: string | null;
  configId: string | null;
  historyId: string;
  errorMessage: string;
  endedAt: string;
  /** Retries already performed in the chain before this alert (when deferred). */
  retryAttempts?: number;
  /** restore.failed only: the restore attempt row id. */
  restoreId?: string;
  /** restore.failed only: human description of the restore target. */
  restoreTarget?: string;
  /** backup.containers_not_started: Docker host and container names left stopped. */
  host?: string;
  containers?: string[];
} & NotificationContextFields;

/** Copy the context fields that are explicitly set (undefined stays omitted). */
export function pickContextFields(
  input: NotificationContextFields
): NotificationContextFields {
  const out: NotificationContextFields = {};
  if (input.serverName !== undefined) out.serverName = input.serverName;
  if (input.source !== undefined) out.source = input.source;
  if (input.destination !== undefined) out.destination = input.destination;
  if (input.url !== undefined) out.url = input.url;
  if (input.instanceName !== undefined) out.instanceName = input.instanceName;
  return out;
}

/** Every delivered payload carries all context fields (empty when unknown). */
export function withPayloadDefaults<T extends NotificationContextFields>(payload: T): T {
  return {
    ...payload,
    serverName: payload.serverName ?? null,
    source: payload.source ?? '',
    destination: payload.destination ?? '',
    url: payload.url ?? '',
    instanceName: payload.instanceName ?? '',
  };
}

export type FailureWebhookConfig = {
  url: string;
  method: WebhookHttpMethod;
  /** Raw header lines or JSON object string from settings */
  headersRaw: string;
  /** Body template; empty means default JSON payload (POST/PUT only) */
  bodyTemplate: string;
};

export type WebhookUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Validate a failure webhook URL (after tag substitution for the final request).
 * HTTPS is required except for localhost / private LAN hosts when ALLOW_LAN_WEBHOOKS is on (default).
 * Link-local / IMDS addresses are always rejected, including via HTTPS.
 */
export function validateFailureWebhookUrl(
  raw: string | null | undefined,
  options?: { allowHttpLocal?: boolean }
): WebhookUrlValidation {
  const allowLan = options?.allowHttpLocal ?? undefined;
  return validateHttpUrl(
    raw,
    webhookUrlPolicy(allowLan === undefined ? undefined : { allowLan })
  );
}

export function buildBackupFailedPayload(input: {
  historyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
  retryAttempts?: number;
} & NotificationContextFields): BackupFailedPayload {
  const payload: BackupFailedPayload = {
    event: 'backup.failed',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId,
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
  if (input.retryAttempts !== undefined) {
    payload.retryAttempts = input.retryAttempts;
  }
  return payload;
}

export function buildBackupOverduePayload(input: {
  historyId?: string | null;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'backup.overdue',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId ?? '',
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function buildBackupWarningPayload(input: {
  historyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'backup.warning',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId,
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function buildVerifyFailedPayload(input: {
  /** verify_runs id of the check that found problems. */
  verifyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'backup.verify_failed',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.verifyId,
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function buildRestoreTestFailedPayload(input: {
  /** verify_runs id of the failed restore test. */
  verifyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'backup.restore_test_failed',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.verifyId,
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function buildContainersNotStartedPayload(input: {
  historyId: string;
  host: string;
  containers: string[];
  errorMessage?: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
}): BackupFailedPayload {
  const errorMessage =
    input.errorMessage ??
    `Containers not started on ${input.host}: ${input.containers.join(', ')}`;
  return {
    event: 'backup.containers_not_started',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId,
    errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    host: input.host,
    containers: input.containers,
  };
}

export function buildRestoreFailedPayload(input: {
  restoreId?: string | null;
  historyId?: string | null;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  restoreTarget?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'restore.failed',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId ?? '',
    restoreId: input.restoreId ?? '',
    restoreTarget: input.restoreTarget ?? '',
    errorMessage: input.errorMessage,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function buildStartupFailedPayload(input: {
  version: string;
  error: string;
  endedAt?: Date;
} & NotificationContextFields): BackupFailedPayload {
  return {
    event: 'instance.startup_failed',
    backupName: null,
    configId: null,
    historyId: '',
    instanceName: input.instanceName,
    errorMessage:
      `LazyBackup ${input.version} did not finish starting, so scheduled backups may not run: ${input.error}. ` +
      'See the container log.',
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function payloadToTags(payload: BackupFailedPayload): Record<WebhookTagKey, string> {
  return {
    event: payload.event,
    backupName: payload.backupName ?? '',
    configId: payload.configId ?? '',
    historyId: payload.historyId,
    restoreId: payload.restoreId ?? '',
    restoreTarget: payload.restoreTarget ?? '',
    errorMessage: payload.errorMessage,
    endedAt: payload.endedAt,
    retryAttempts:
      payload.retryAttempts !== undefined ? String(payload.retryAttempts) : '0',
    serverName: payload.serverName ?? '',
    source: payload.source ?? '',
    destination: payload.destination ?? '',
    url: payload.url ?? '',
    instanceName: payload.instanceName ?? '',
    title:
      payload.event === 'backup.overdue'
        ? 'Backup overdue'
        : payload.event === 'backup.verify_failed'
          ? 'Backup verification found problems'
          : payload.event === 'backup.restore_test_failed'
            ? 'Backup restore test failed'
          : payload.event === 'backup.containers_not_started'
            ? 'Containers not started after backup'
          : payload.event === 'restore.failed'
            ? 'Restore failed'
          : payload.event === 'instance.startup_failed'
            ? 'LazyBackup failed to start'
          : payload.event === 'backup.warning'
            ? 'Backup finished with warnings'
            : 'Backup failed',
  };
}

/**
 * Replace `{{tag}}` placeholders. Unknown tags are left as-is.
 * Values are inserted as-is (caller should URL-encode when building query strings if needed).
 */
export function applyWebhookTemplate(
  template: string,
  tags: Record<string, string>,
  options?: { encodeUriComponent?: boolean }
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (full, key: string) => {
    if (!(key in tags)) return full;
    const value = tags[key] ?? '';
    return options?.encodeUriComponent ? encodeURIComponent(value) : value;
  });
}

/**
 * For URL templates, encode tag values so query strings stay valid.
 */
export function applyWebhookUrlTemplate(
  template: string,
  tags: Record<string, string>
): string {
  return applyWebhookTemplate(template, tags, { encodeUriComponent: true });
}

export function parseWebhookMethod(raw: string | null | undefined): WebhookHttpMethod {
  const upper = (raw ?? 'POST').trim().toUpperCase();
  if (upper === 'GET' || upper === 'PUT') return upper;
  return 'POST';
}

/**
 * Parse headers from either:
 * - JSON object: `{"Authorization":"Bearer x"}`
 * - Line format: `Name: value` (one per line)
 */
export function parseWebhookHeaders(
  raw: string | null | undefined
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, headers: {} };
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Headers JSON must be an object' };
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== 'string') {
          return { ok: false, error: `Header "${key}" must be a string` };
        }
        if (isForbiddenRequestHeader(key)) {
          return { ok: false, error: `Header "${key}" is not allowed` };
        }
        headers[key] = value;
      }
      return { ok: true, headers };
    } catch {
      return { ok: false, error: 'Invalid headers JSON' };
    }
  }

  const headers: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(':');
    if (idx <= 0) {
      return {
        ok: false,
        error: `Invalid header line "${t}" (use Name: value or a JSON object)`,
      };
    }
    const name = t.slice(0, idx).trim();
    const value = t.slice(idx + 1).trim();
    if (!name) {
      return { ok: false, error: 'Header name cannot be empty' };
    }
    if (isForbiddenRequestHeader(name)) {
      return { ok: false, error: `Header "${name}" is not allowed` };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

/** Hide URLs/tokens/passwords that a low-level error might echo. */
export function scrubNotificationError(
  message: string,
  secrets: Array<string | null | undefined> = []
): string {
  let out = message
  for (const raw of secrets) {
    const secret = (raw ?? '').trim()
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join('[redacted]')
    try {
      const parsed = new URL(secret)
      if (parsed.pathname && parsed.pathname !== '/') {
        out = out.split(parsed.pathname).join('[redacted]')
      }
      if (parsed.search) out = out.split(parsed.search).join('[redacted]')
    } catch {
      // not a URL
    }
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, 500)
}

export function buildDefaultWebhookBody(payload: BackupFailedPayload): string {
  return JSON.stringify(withPayloadDefaults(payload));
}

/**
 * POST/GET/PUT to the webhook URL with optional header/body templates.
 * Never throws.
 */
export async function postFailureWebhook(
  config: FailureWebhookConfig | string,
  payload: BackupFailedPayload,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<{ ok: boolean; error?: string }> {
  const cfg: FailureWebhookConfig =
    typeof config === 'string'
      ? { url: config, method: 'POST', headersRaw: '', bodyTemplate: '' }
      : config;

  const fullPayload = withPayloadDefaults(payload);
  const tags = payloadToTags(fullPayload);
  const resolvedUrl = applyWebhookUrlTemplate(cfg.url, tags).trim();
  const validation = validateFailureWebhookUrl(resolvedUrl);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }

  const headersParsed = parseWebhookHeaders(cfg.headersRaw);
  if (!headersParsed.ok) {
    return { ok: false, error: headersParsed.error };
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(headersParsed.headers)) {
    headers[name] = applyWebhookTemplate(value, tags);
  }

  const method = parseWebhookMethod(cfg.method);
  let body: string | undefined;

  if (method !== 'GET') {
    const template = cfg.bodyTemplate.trim();
    body = template
      ? applyWebhookTemplate(template, tags)
      : buildDefaultWebhookBody(fullPayload);

    const hasContentType = Object.keys(headers).some(
      (k) => k.toLowerCase() === 'content-type'
    );
    if (!hasContentType) {
      // Default JSON when body looks like JSON or is the built-in payload
      const looksJson =
        !template ||
        (body.trim().startsWith('{') && body.trim().endsWith('}')) ||
        (body.trim().startsWith('[') && body.trim().endsWith(']'));
      if (looksJson) {
        headers['Content-Type'] = 'application/json';
      } else {
        headers['Content-Type'] = 'text/plain; charset=utf-8';
      }
    }
  }

  const fetchImpl = options?.fetchImpl;
  const timeoutMs = options?.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const policy = webhookUrlPolicy();

  try {
    const response = await (fetchImpl
      ? fetchImpl(validation.url, {
          method,
          headers,
          body,
          signal: controller.signal,
          redirect: 'manual',
        })
      : pinnedFetch(validation.url, policy, {
          method,
          headers,
          body,
          signal: controller.signal,
        }));

    if (response.status >= 300 && response.status < 400) {
      return { ok: false, error: 'Webhook redirect was blocked' };
    }

    if (!response.ok) {
      return { ok: false, error: `Webhook responded with HTTP ${response.status}` };
    }
    return { ok: true };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === 'AbortError'
          ? 'Webhook request timed out'
          : error.message
        : 'Webhook request failed';
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function loadFailureWebhookConfig(): Promise<FailureWebhookConfig | null> {
  const { db } = await import('@/lib/db');
  const { settings } = await import('@/lib/db/schema');
  const { inArray } = await import('drizzle-orm');

  const keys = [
    FAILURE_WEBHOOK_URL_KEY,
    FAILURE_WEBHOOK_METHOD_KEY,
    FAILURE_WEBHOOK_HEADERS_KEY,
    FAILURE_WEBHOOK_BODY_KEY,
  ];
  const rows = await db.query.settings.findMany({
    where: inArray(settings.key, keys),
  });
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value ?? '']));
  const url = map[FAILURE_WEBHOOK_URL_KEY]?.trim();
  if (!url) return null;

  return {
    url,
    method: parseWebhookMethod(map[FAILURE_WEBHOOK_METHOD_KEY]),
    headersRaw: map[FAILURE_WEBHOOK_HEADERS_KEY] ?? '',
    bodyTemplate: map[FAILURE_WEBHOOK_BODY_KEY] ?? '',
  };
}

/** Alert about containers left stopped after a run. Never throws. */
export async function notifyContainersNotStarted(input: {
  historyId: string;
  host: string;
  containers: string[];
  errorMessage?: string;
  configId?: string | null;
  backupName?: string | null;
}): Promise<void> {
  try {
    const { loadBackupNoticeContext } = await import('@/lib/notify/context');
    const info = await loadBackupNoticeContext({
      historyId: input.historyId,
      configId: input.configId,
    });
    const payload: BackupFailedPayload = {
      ...buildContainersNotStartedPayload({
        ...input,
        configId: input.configId ?? info?.configId ?? null,
        backupName: input.backupName ?? info?.backupName ?? null,
      }),
      ...(info
        ? {
            serverName: info.serverName,
            source: info.source,
            destination: info.destination,
          }
        : {}),
    };
    const { dispatchNotificationEvent } = await import('./dispatcher');
    const result = await dispatchNotificationEvent(payload);
    if (result.configured && !result.ok) {
      console.error(
        `Containers-not-started alert failed, will be sent again later: ${result.error ?? 'unknown error'}`
      );
    }
  } catch (error) {
    console.error('Containers-not-started notify error:', error);
  }
}

/**
 * Look up settings + history context and dispatch the failure alert to the
 * main webhook and every subscribed channel (fire-and-forget safe).
 */
export async function notifyBackupFailure(input: {
  historyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  retryAttempts?: number;
}): Promise<void> {
  try {
    const { loadBackupNoticeContext } = await import('@/lib/notify/context');
    const info = await loadBackupNoticeContext({
      historyId: input.historyId,
      configId: input.configId,
    });
    const configId = input.configId ?? info?.configId ?? null;
    const backupName = input.backupName ?? info?.backupName ?? null;
    const payload = buildBackupFailedPayload({
      historyId: input.historyId,
      errorMessage: input.errorMessage,
      configId,
      backupName,
      retryAttempts: input.retryAttempts,
      ...(info
        ? {
            serverName: info.serverName,
            source: info.source,
            destination: info.destination,
          }
        : {}),
    });
    const { dispatchNotificationEvent } = await import('./dispatcher');
    const result = await dispatchNotificationEvent(payload);
    if (result.configured && !result.ok) {
      console.error(
        `Failure notification failed, will be sent again later: ${result.error ?? 'unknown error'}`
      );
    }
  } catch (error) {
    console.error('Failure webhook notify error:', error);
  }
}


export type RestoreFailureNotice = {
  restoreId?: string | null;
  historyId: string;
  configId: string;
  errorMessage: string;
  target?: RestoreTargetSummary | null;
  restoreTarget?: string | null;
  backupName?: string | null;
  endedAt?: Date;
};

export type RestoreFailureNotifyOverrides = {
  loadServerName?: (serverId: string) => Promise<string | null>;
  loadWebhook?: () => Promise<FailureWebhookConfig | null>;
  send?: (
    config: FailureWebhookConfig,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>;
  loadBackupName?: (configId: string) => Promise<string | null>;
  logError?: (message: string, error?: unknown) => void;
  now?: () => Date;
};

async function defaultLoadServerName(serverId: string): Promise<string | null> {
  const [{ db }, { servers }, { eq }] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/db/schema'),
    import('drizzle-orm'),
  ]);
  const [row] = await db
    .select({ name: servers.name })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  return row?.name?.trim() || null;
}

async function defaultLoadBackupName(configId: string): Promise<string | null> {
  try {
    const { db } = await import('@/lib/db');
    const { backupConfigs } = await import('@/lib/db/schema');
    const { eq } = await import('drizzle-orm');
    const row = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, configId),
      columns: { name: true },
    });
    return row?.name ?? null;
  } catch {
    return null;
  }
}

/**
 * Fire the failure webhook for a failed restore (`event: 'restore.failed'`).
 * Never throws; a broken/unconfigured webhook never changes a restore result.
 */
export async function notifyRestoreFailure(
  input: RestoreFailureNotice,
  overrides: RestoreFailureNotifyOverrides = {}
): Promise<boolean> {
  const legacyPath = Boolean(overrides.send || overrides.loadWebhook);
  const loadWebhook = overrides.loadWebhook ?? loadFailureWebhookConfig;
  const send =
    overrides.send ??
    (async (config: FailureWebhookConfig, payload: BackupFailedPayload) => {
      const { sendAlertReliably } = await import('./alert-outbox');
      return sendAlertReliably(config, payload);
    });
  const loadBackupName = overrides.loadBackupName ?? defaultLoadBackupName;
  const loadServerName = overrides.loadServerName ?? defaultLoadServerName;
  const logError =
    overrides.logError ??
    ((message: string, error?: unknown) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    });
  const now = overrides.now ?? (() => new Date());
  try {
    if (legacyPath) {
      const webhook = await loadWebhook();
      if (!webhook) return false;
      let backupName = input.backupName ?? null;
      if (!backupName && input.configId) {
        backupName = await loadBackupName(input.configId);
      }
      let restoreTarget = input.restoreTarget ?? null;
      if (!restoreTarget && input.target) {
        const { serverId } = input.target;
        // The alert must go out even when the name lookup fails: fall back to the id.
        const serverName = serverId
          ? await loadServerName(serverId).catch(() => null)
          : null;
        restoreTarget = formatRestoreTarget(input.target, serverName);
      }
      const payload = buildRestoreFailedPayload({
        restoreId: input.restoreId ?? null,
        historyId: input.historyId,
        configId: input.configId,
        backupName,
        restoreTarget,
        errorMessage: input.errorMessage,
        endedAt: input.endedAt ?? now(),
      });
      const result = await send(webhook, payload);
      if (!result.ok) {
        logError(
          `Restore failure webhook failed for restore ${input.restoreId ?? '(unknown)'}: ${
            result.error ?? 'unknown error'
          }`
        );
        return false;
      }
      return true;
    }

    let backupName = input.backupName ?? null;
    if (!backupName && input.configId) {
      backupName = await loadBackupName(input.configId);
    }
    let restoreTarget = input.restoreTarget ?? null;
    if (!restoreTarget && input.target) {
      const { serverId } = input.target;
      const serverName = serverId
        ? await loadServerName(serverId).catch(() => null)
        : null;
      restoreTarget = formatRestoreTarget(input.target, serverName);
    }
    const payload = buildRestoreFailedPayload({
      restoreId: input.restoreId ?? null,
      historyId: input.historyId,
      configId: input.configId,
      backupName,
      restoreTarget,
      errorMessage: input.errorMessage,
      endedAt: input.endedAt ?? now(),
    });
    const { dispatchNotificationEvent } = await import('./dispatcher');
    const result = await dispatchNotificationEvent(payload);
    if (result.configured && !result.ok) {
      logError(
        `Restore failure webhook failed for restore ${input.restoreId ?? '(unknown)'}: ${
          result.error ?? 'unknown error'
        }`
      );
      return false;
    }
    return result.ok;
  } catch (error) {
    logError('Restore failure webhook notify error:', error);
    return false;
  }
}

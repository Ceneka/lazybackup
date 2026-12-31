import { pinnedFetch } from '@/lib/net/pinned-fetch';
import { webhookUrlPolicy } from '@/lib/net/url-guard';
import {
  WEBHOOK_TIMEOUT_MS,
  applyWebhookTemplate,
  applyWebhookUrlTemplate,
  buildBackupWarningPayload,
  parseWebhookHeaders,
  pickContextFields,
  validateFailureWebhookUrl,
  type BackupFailedPayload,
  type NotificationContextFields,
} from '@/lib/notify/failure-webhook';
import { enrichNotificationPayload, loadBackupNoticeContext } from '@/lib/notify/context';
import { listRunWarnings } from '@/lib/backup/run-warnings';
import {
  parseSuccessPingMethod,
  type SuccessPingTagKey,
  type WebhookHttpMethod,
} from '@/lib/notify/presets';

export const SUCCESS_PING_URL_KEY = 'successPingUrl';
export const SUCCESS_PING_METHOD_KEY = 'successPingMethod';
export const SUCCESS_PING_HEADERS_KEY = 'successPingHeaders';
export const SUCCESS_PING_BODY_KEY = 'successPingBody';

export type BackupSucceededPayload = {
  event: 'backup.succeeded';
  backupName: string | null;
  configId: string | null;
  historyId: string;
  endedAt: string;
} & NotificationContextFields;

export const SUCCESS_PING_MAX_RETRIES = 3;
/** Short backoff between attempts (ms) after network errors and 5xx replies. */
export const SUCCESS_PING_RETRY_DELAYS_MS = [500, 1000, 2000] as const;

export type SuccessPingResult = {
  ok: boolean;
  error?: string;
  /** Network error or 5xx: worth trying again. */
  retryable?: boolean;
};

export type SuccessPingConfig = {
  url: string;
  method: WebhookHttpMethod;
  headersRaw: string;
  bodyTemplate: string;
};

export function buildBackupSucceededPayload(input: {
  historyId: string;
  configId?: string | null;
  backupName?: string | null;
  endedAt?: Date;
} & NotificationContextFields): BackupSucceededPayload {
  return {
    event: 'backup.succeeded',
    backupName: input.backupName ?? null,
    configId: input.configId ?? null,
    historyId: input.historyId,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    ...pickContextFields(input),
  };
}

export function successPayloadToTags(
  payload: BackupSucceededPayload
): Record<SuccessPingTagKey, string> {
  return {
    event: payload.event,
    backupName: payload.backupName ?? '',
    configId: payload.configId ?? '',
    historyId: payload.historyId,
    endedAt: payload.endedAt,
    serverName: payload.serverName ?? '',
    source: payload.source ?? '',
    destination: payload.destination ?? '',
    url: payload.url ?? '',
    instanceName: payload.instanceName ?? '',
  };
}

function fullSuccessPayload(payload: BackupSucceededPayload): BackupSucceededPayload {
  return {
    ...payload,
    serverName: payload.serverName ?? null,
    source: payload.source ?? '',
    destination: payload.destination ?? '',
    url: payload.url ?? '',
    instanceName: payload.instanceName ?? '',
  };
}

export function buildDefaultSuccessPingBody(payload: BackupSucceededPayload): string {
  return JSON.stringify(fullSuccessPayload(payload));
}

/**
 * GET/POST/PUT to the success ping URL with optional header/body templates.
 * Never throws.
 */
export async function postSuccessPing(
  config: SuccessPingConfig | string,
  payload: BackupSucceededPayload,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<SuccessPingResult> {
  const cfg: SuccessPingConfig =
    typeof config === 'string'
      ? { url: config, method: 'GET', headersRaw: '', bodyTemplate: '' }
      : config;

  const fullPayload = fullSuccessPayload(payload)
  const tags = successPayloadToTags(fullPayload);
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

  const method = parseSuccessPingMethod(cfg.method);
  let body: string | undefined;

  if (method !== 'GET') {
    const template = cfg.bodyTemplate.trim();
    body = template
      ? applyWebhookTemplate(template, tags)
      : buildDefaultSuccessPingBody(fullPayload);

    const hasContentType = Object.keys(headers).some(
      (k) => k.toLowerCase() === 'content-type'
    );
    if (!hasContentType) {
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
      return { ok: false, error: 'Success ping redirect was blocked' };
    }

    if (!response.ok) {
      return {
        ok: false,
        error: `Success ping responded with HTTP ${response.status}`,
        retryable: response.status >= 500,
      };
    }
    return { ok: true };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === 'AbortError'
          ? 'Success ping timed out'
          : error.message
        : 'Success ping failed';
    return { ok: false, error: message, retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a success ping and retry up to 3 times with short backoff on network
 * errors and 5xx replies. Never throws.
 */
export async function postSuccessPingWithRetry(
  config: SuccessPingConfig | string,
  payload: BackupSucceededPayload,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    retries?: number;
    retryDelaysMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<SuccessPingResult> {
  const retries = options.retries ?? SUCCESS_PING_MAX_RETRIES;
  const delays = options.retryDelaysMs ?? SUCCESS_PING_RETRY_DELAYS_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last: SuccessPingResult = { ok: false, error: 'Success ping failed' };
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    last = await postSuccessPing(config, payload, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    if (last.ok || !last.retryable || attempt === retries) return last;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 0;
    if (delay > 0) await sleep(delay);
  }
  return last;
}

async function loadSuccessPingConfigFromDb(): Promise<SuccessPingConfig | null> {
  const { db } = await import('@/lib/db');
  const { settings } = await import('@/lib/db/schema');
  const { inArray } = await import('drizzle-orm');

  const keys = [
    SUCCESS_PING_URL_KEY,
    SUCCESS_PING_METHOD_KEY,
    SUCCESS_PING_HEADERS_KEY,
    SUCCESS_PING_BODY_KEY,
  ];
  const rows = await db.query.settings.findMany({
    where: inArray(settings.key, keys),
  });
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value ?? '']));
  const url = map[SUCCESS_PING_URL_KEY]?.trim();
  if (!url) return null;

  return {
    url,
    method: parseSuccessPingMethod(map[SUCCESS_PING_METHOD_KEY]),
    headersRaw: map[SUCCESS_PING_HEADERS_KEY] ?? '',
    bodyTemplate: map[SUCCESS_PING_BODY_KEY] ?? '',
  };
}

/**
 * Look up settings + history context and fire the success ping(s) and the
 * `backup.warning` event when the run had warnings. Only called once a run is
 * actually delivered (not while a Bro Space artifact is still pending).
 */
export type SuccessNotifyOverrides = {
  postPing?: typeof postSuccessPingWithRetry;
  dispatch?: (payload: BackupFailedPayload) => Promise<{
    configured: boolean;
    ok: boolean;
    error?: string;
  }>;
};

export async function notifyBackupSuccess(
  input: {
    historyId: string;
    configId?: string | null;
    backupName?: string | null;
  },
  overrides: SuccessNotifyOverrides = {}
): Promise<void> {
  const postPing = overrides.postPing ?? postSuccessPingWithRetry;
  try {
    const info = await loadBackupNoticeContext({
      historyId: input.historyId,
      configId: input.configId,
    });
    const configId = input.configId ?? info?.configId ?? null;
    const backupName = input.backupName ?? info?.backupName ?? null;
    const context = info
      ? {
          serverName: info.serverName,
          source: info.source,
          destination: info.destination,
        }
      : {};
    const payload = await enrichNotificationPayload(
      buildBackupSucceededPayload({
        historyId: input.historyId,
        configId,
        backupName,
        ...context,
      })
    );

    const globalConfig = await loadSuccessPingConfigFromDb();
    if (globalConfig) {
      const result = await postPing(globalConfig, payload);
      if (!result.ok) {
        console.error(`Success ping failed: ${result.error}`);
      }
    }
    const perBackupUrl = info?.successPingUrl?.trim();
    if (perBackupUrl) {
      const result = await postPing(perBackupUrl, payload);
      if (!result.ok) {
        console.error(`Backup success ping failed: ${result.error}`);
      }
    }

    if (info?.status === 'success' && info.hasWarnings && !info.mailboxPending) {
      const warnings = listRunWarnings(info.logOutput, 3);
      const detail =
        warnings.total > 0
          ? `Backup finished with warnings: ${warnings.lines[0]}${
              warnings.total > 1 ? ` (and ${warnings.total - 1} more)` : ''
            }`
          : 'Backup finished with warnings';
      const warningPayload = await enrichNotificationPayload(
        buildBackupWarningPayload({
          historyId: input.historyId,
          configId,
          backupName,
          errorMessage: detail,
          ...context,
        })
      );
      const dispatch =
        overrides.dispatch ??
        (async (warning: BackupFailedPayload) => {
          const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher');
          return dispatchNotificationEvent(warning);
        });
      const dispatched = await dispatch(warningPayload);
      if (dispatched.configured && !dispatched.ok) {
        console.error(`Backup warning notification failed: ${dispatched.error ?? 'unknown error'}`);
      }
    }
  } catch (error) {
    console.error('Success ping notify error:', error);
  }
}

import { APP_VERSION } from '@/lib/app-version';
import {
  buildStartupFailedPayload,
  loadFailureWebhookConfig,
  postFailureWebhook,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from '@/lib/notify/failure-webhook';

/** Last startup failure alerted (JSON `{version, error, sentAt}`). */
export const STARTUP_ALERT_KEY = 'startupFailureAlert';
/** A container that restarts by itself must not send the same alert every time. */
const REPEAT_AFTER_MS = 24 * 60 * 60 * 1000;
/** The network is often not up yet when a host boots. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];

type RuntimeDb = (typeof import('@/lib/db'))['db'];

type AlertOptions = {
  database?: RuntimeDb;
  loadWebhook?: () => Promise<FailureWebhookConfig | null>;
  send?: (
    config: FailureWebhookConfig,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Test seam for the channel-aware dispatcher. */
  dispatch?: (
    payload: BackupFailedPayload,
    options?: { outbox?: boolean }
  ) => Promise<{ ok: boolean; configured?: boolean; error?: string }>;
  now?: Date;
  retryDelaysMs?: number[];
};

async function open(database?: RuntimeDb) {
  const [db, { settings }, { eq }] = await Promise.all([
    database ?? import('@/lib/db').then((module) => module.db),
    import('@/lib/db/schema'),
    import('drizzle-orm'),
  ]);
  return { db, settings, eq };
}

function alreadySent(value: string | null | undefined, error: string, now: Date): boolean {
  try {
    const last = JSON.parse(value ?? '') as { version?: string; error?: string; sentAt?: string };
    const age = now.getTime() - Date.parse(last.sentAt ?? '');
    return last.version === APP_VERSION && last.error === error && age >= 0 && age < REPEAT_AFTER_MS;
  } catch {
    return false;
  }
}

/**
 * Tell the failure webhook that startup failed. Works without the alert outbox:
 * its table may not exist yet and nothing resends it while startup is broken.
 * Returns whether an alert was delivered.
 */
export async function alertStartupFailure(
  error: unknown,
  options: AlertOptions = {}
): Promise<boolean> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  const now = options.now ?? new Date();
  const legacy = Boolean(options.loadWebhook || options.send);
  const payload = buildStartupFailedPayload({ version: APP_VERSION, error: message, endedAt: now });
  const send = options.send ?? ((config, data) => postFailureWebhook(config, data));
  const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS;

  if (legacy) {
    const webhook = await (options.loadWebhook ?? loadFailureWebhookConfig)();
    if (!webhook) return false;
    const { db, settings, eq } = await open(options.database);
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, STARTUP_ALERT_KEY));
    if (alreadySent(row?.value, message, now)) return false;

    for (let attempt = 0; ; attempt += 1) {
      const result = await send(webhook, payload);
      if (result.ok) break;
      const delay = delays[attempt];
      console.error(`Startup failure webhook failed: ${result.error ?? 'unknown error'}`);
      if (delay === undefined) return false;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay).unref?.();
      });
    }
    await markSent(options.database, message, now);
    return true;
  }

  const { db, settings, eq } = await open(options.database);
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, STARTUP_ALERT_KEY));
  if (alreadySent(row?.value, message, now)) return false;

  const dispatch =
    options.dispatch ??
    (async (data: BackupFailedPayload, dispatchOptions?: { outbox?: boolean }) => {
      const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher');
      return dispatchNotificationEvent(data, { outbox: dispatchOptions?.outbox === true });
    });

  for (let attempt = 0; ; attempt += 1) {
    const result = await dispatch(payload, { outbox: false });
    if (!result.configured) return false;
    if (result.ok) break;
    const delay = delays[attempt];
    console.error(`Startup failure webhook failed: ${result.error ?? 'unknown error'}`);
    if (delay === undefined) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delay).unref?.();
    });
  }
  await markSent(options.database, message, now);
  return true;
}

async function markSent(database: RuntimeDb | undefined, message: string, now: Date) {
  const { db, settings } = await open(database);
  const value = JSON.stringify({ version: APP_VERSION, error: message, sentAt: now.toISOString() });
  // A full disk may be what broke startup: the alert went out either way.
  await db
    .insert(settings)
    .values({ id: STARTUP_ALERT_KEY, key: STARTUP_ALERT_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
    .catch(() => {});
}

export async function clearStartupFailureAlert(database?: RuntimeDb): Promise<void> {
  const { db, settings, eq } = await open(database);
  await db.delete(settings).where(eq(settings.key, STARTUP_ALERT_KEY));
}

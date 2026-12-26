import {
  loadFailureWebhookConfig,
  postFailureWebhook,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from '@/lib/notify/failure-webhook'

/**
 * Failure alerts that were not delivered yet.
 *
 * A network outage usually breaks the backup and the webhook together, so one
 * attempt is not enough. Every alert is stored before the first attempt and
 * removed once the endpoint accepts it; what is left is sent again by the
 * 10-minute alert checker (`overdue-alert.ts`), also after a restart.
 */

/** First resend; doubles per attempt up to `RESEND_MAX_DELAY_MS`. */
export const RESEND_BASE_DELAY_MS = 10 * 60 * 1000
export const RESEND_MAX_DELAY_MS = 60 * 60 * 1000
/** An alert older than this, or tried this often, is dropped with a log line. */
export const ALERT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000
export const ALERT_MAX_ATTEMPTS = 80
/** Newest alerts kept while an endpoint is down. */
export const ALERT_MAX_STORED = 200
/** Work done by one checker pass. */
export const RESEND_BATCH = 20
const STOP_AFTER_CONSECUTIVE_FAILURES = 3

type RuntimeDb = (typeof import('@/lib/db'))['db']

type SendResult = { ok: boolean; error?: string }
export type AlertSender = (
  config: FailureWebhookConfig,
  payload: BackupFailedPayload
) => Promise<SendResult>

async function openOutbox(database?: RuntimeDb) {
  const [db, { alertOutbox }, orm] = await Promise.all([
    database ?? import('@/lib/db').then((module) => module.db),
    import('@/lib/db/schema'),
    import('drizzle-orm'),
  ])
  return { db, alertOutbox, orm }
}

/** One alert per event and run: storing the same failure twice sends it once. */
export function alertId(payload: BackupFailedPayload): string {
  return `${payload.event}:${payload.restoreId || payload.historyId}`
}

export function resendDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 10)
  return Math.min(RESEND_BASE_DELAY_MS * 2 ** exponent, RESEND_MAX_DELAY_MS)
}

async function attempt(
  send: AlertSender,
  config: FailureWebhookConfig,
  payload: BackupFailedPayload
): Promise<SendResult> {
  try {
    return await send(config, payload)
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Webhook request failed',
    }
  }
}

/**
 * Store the alert, try it once and keep it for the checker if that fails.
 * A storage problem never prevents the attempt itself. Never throws.
 */
export async function sendAlertReliably(
  config: FailureWebhookConfig,
  payload: BackupFailedPayload,
  options: { send?: AlertSender; database?: RuntimeDb; now?: () => Date } = {}
): Promise<SendResult> {
  const send = options.send ?? ((cfg, data) => postFailureWebhook(cfg, data))
  const now = options.now ?? (() => new Date())
  const id = alertId(payload)

  let stored = false
  try {
    const { db, alertOutbox } = await openOutbox(options.database)
    const createdAt = now()
    await db
      .insert(alertOutbox)
      .values({
        id,
        payload: JSON.stringify(payload),
        attempts: 0,
        createdAt,
        // Leaves the attempt below alone; the checker takes over if we die here.
        nextAttemptAt: new Date(createdAt.getTime() + RESEND_BASE_DELAY_MS),
      })
      .onConflictDoNothing()
    stored = true
  } catch (error) {
    console.warn('Could not store a failure alert for resending:', error)
  }

  const result = await attempt(send, config, payload)
  if (stored) {
    try {
      await recordAttempt(id, 0, result, now(), options.database)
    } catch (error) {
      console.warn('Could not update a stored failure alert:', error)
    }
  }
  return result
}

async function recordAttempt(
  id: string,
  attemptsBefore: number,
  result: SendResult,
  now: Date,
  database?: RuntimeDb
): Promise<void> {
  const { db, alertOutbox, orm } = await openOutbox(database)
  if (result.ok) {
    await db.delete(alertOutbox).where(orm.eq(alertOutbox.id, id))
    return
  }
  const attempts = attemptsBefore + 1
  await db
    .update(alertOutbox)
    .set({
      attempts,
      lastError: (result.error ?? 'unknown error').slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + resendDelayMs(attempts)),
    })
    .where(orm.eq(alertOutbox.id, id))
}

export type ResendResult = { sent: number; failed: number; dropped: number }

/**
 * Send stored alerts that are due, oldest first. Gives up on alerts past their
 * age or attempt limit, and stops early when the endpoint is still down.
 */
export async function resendUndeliveredAlerts(
  options: {
    send?: AlertSender
    loadWebhook?: () => Promise<FailureWebhookConfig | null>
    database?: RuntimeDb
    now?: Date
  } = {}
): Promise<ResendResult> {
  const send = options.send ?? ((cfg, data) => postFailureWebhook(cfg, data))
  const now = options.now ?? new Date()
  const result: ResendResult = { sent: 0, failed: 0, dropped: 0 }
  const { db, alertOutbox, orm } = await openOutbox(options.database)

  const stored = await db
    .select()
    .from(alertOutbox)
    .orderBy(orm.desc(alertOutbox.createdAt))
  if (stored.length === 0) return result

  const expired = stored.filter(
    (row, index) =>
      index >= ALERT_MAX_STORED ||
      row.attempts >= ALERT_MAX_ATTEMPTS ||
      now.getTime() - row.createdAt.getTime() > ALERT_MAX_AGE_MS
  )
  if (expired.length > 0) {
    const ids = expired.map((row) => row.id)
    await db.delete(alertOutbox).where(orm.inArray(alertOutbox.id, ids))
    result.dropped = expired.length
    console.error(
      `Gave up on ${expired.length} undelivered failure alert(s): ${ids.slice(0, 5).join(', ')}` +
        (expired[0]!.lastError ? ` (last error: ${expired[0]!.lastError})` : '')
    )
  }

  const webhook = await (options.loadWebhook ?? loadFailureWebhookConfig)()
  if (!webhook) return result

  const gone = new Set(expired.map((row) => row.id))
  const due = stored
    .filter((row) => !gone.has(row.id) && row.nextAttemptAt.getTime() <= now.getTime())
    .reverse()
    .slice(0, RESEND_BATCH)

  let consecutiveFailures = 0
  for (const row of due) {
    if (consecutiveFailures >= STOP_AFTER_CONSECUTIVE_FAILURES) break
    let payload: BackupFailedPayload
    try {
      payload = JSON.parse(row.payload) as BackupFailedPayload
    } catch {
      await db.delete(alertOutbox).where(orm.eq(alertOutbox.id, row.id))
      result.dropped += 1
      continue
    }
    const outcome = await attempt(send, webhook, payload)
    await recordAttempt(row.id, row.attempts, outcome, now, options.database)
    if (outcome.ok) {
      result.sent += 1
      consecutiveFailures = 0
    } else {
      result.failed += 1
      consecutiveFailures += 1
    }
  }
  return result
}

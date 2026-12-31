import { parseWebhookHeaders, validateFailureWebhookUrl, type FailureWebhookConfig } from '@/lib/notify/failure-webhook'
import {
  NOTIFICATION_EVENT_TYPES,
  normalizeNotificationEvents,
  type NotificationEventType,
} from '@/lib/notify/events'
import {
  validateEmailConfigShape,
  type EmailChannelConfig,
} from '@/lib/notify/email'
import { type WebhookHttpMethod } from '@/lib/notify/presets'
import {
  notificationChannelCreateSchema,
  notificationChannelUpdateSchema,
  type NotificationChannelCreateInput,
  type NotificationChannelUpdateInput,
} from '@/lib/notify/channel-schema'
import { db } from '@/lib/db'
import { notificationChannels } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'

export type NotificationChannelType = 'webhook' | 'email'
export type NotificationChannelRow = typeof notificationChannels.$inferSelect

export type ChannelWebhookConfig = {
  url: string
  method: WebhookHttpMethod
  headersRaw: string
  bodyTemplate: string
}

export type ChannelConfig = ChannelWebhookConfig | EmailChannelConfig

export type NotificationChannelView = {
  id: string
  name: string
  type: NotificationChannelType
  enabled: boolean
  config: Record<string, unknown>
  events: NotificationEventType[]
  hasPassword: boolean
  lastError: string | null
  lastSentAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export class NotificationChannelValidationError extends Error {
  readonly issues: Array<{ path: string[]; message: string }>
  constructor(issues: Array<{ path: string[]; message: string }>) {
    super('Validation error')
    this.name = 'NotificationChannelValidationError'
    this.issues = issues
  }
}

export class NotificationChannelNotFoundError extends Error {
  constructor(id: string) {
    super(`Notification channel ${id} not found`)
    this.name = 'NotificationChannelNotFoundError'
  }
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const URL_TAG_RE = /\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g

function normalizeWebhookConfig(
  raw: Record<string, unknown>,
  stored?: ChannelWebhookConfig
): ChannelWebhookConfig {
  const pick = (key: string, fallback?: string): string =>
    typeof raw[key] === 'string' ? (raw[key] as string) : fallback ?? ''
  const url = pick('url', stored?.url)
  const methodRaw =
    typeof raw.method === 'string' ? raw.method : stored?.method ?? 'POST'
  const method = (() => {
    const upper = methodRaw.trim().toUpperCase()
    return upper === 'GET' || upper === 'PUT' || upper === 'POST'
      ? (upper as WebhookHttpMethod)
      : ('POST' as WebhookHttpMethod)
  })()
  const headersRaw =
    typeof raw.headersRaw === 'string'
      ? raw.headersRaw
      : typeof raw.headers === 'string'
        ? raw.headers
        : stored?.headersRaw ?? ''
  const bodyTemplate =
    typeof raw.bodyTemplate === 'string'
      ? raw.bodyTemplate
      : typeof raw.body === 'string'
        ? raw.body
        : stored?.bodyTemplate ?? ''
  return { url, method, headersRaw, bodyTemplate }
}

function normalizeEmailConfig(
  raw: Record<string, unknown>,
  stored?: EmailChannelConfig
): Partial<EmailChannelConfig> & { to?: unknown } {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(raw, key)
  const result: Record<string, unknown> = { ...(stored ?? {}) }
  for (const key of ['host', 'port', 'tls', 'from', 'user', 'to']) {
    if (has(key)) result[key] = raw[key]
  }
  if (has('password')) {
    const incoming = raw.password
    if (incoming === null) {
      delete result.password
    } else if (typeof incoming === 'string' && incoming.length > 0) {
      result.password = incoming
    } else if (typeof incoming === 'string' && !stored) {
      // Blank password on create is simply no password.
    } else if (typeof incoming === 'string' && stored?.password) {
      // Blank on update keeps the stored password.
    }
  }
  if (typeof result.user === 'string' && !result.user.trim()) {
    delete result.user
  }
  if (typeof result.to === 'string') {
    result.to = result.to
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  return result as Partial<EmailChannelConfig> & { to?: unknown }
}

function validateChannelConfig(
  type: NotificationChannelType,
  raw: Record<string, unknown>,
  stored?: ChannelConfig
):
  | { ok: true; config: ChannelConfig }
  | { ok: false; issues: Array<{ path: string[]; message: string }> } {
  const issues: Array<{ path: string[]; message: string }> = []
  if (type === 'webhook') {
    const config = normalizeWebhookConfig(
      raw,
      stored && 'url' in stored ? stored : undefined
    )
    if (
      raw.method !== undefined &&
      typeof raw.method === 'string' &&
      !['GET', 'POST', 'PUT'].includes(raw.method.trim().toUpperCase())
    ) {
      issues.push({ path: ['config', 'method'], message: 'Use GET, POST or PUT' })
    }
    if (!config.url.trim()) {
      issues.push({ path: ['config', 'url'], message: 'Webhook URL is required' })
    } else if (config.url.length > 2048) {
      issues.push({ path: ['config', 'url'], message: 'Webhook URL is too long' })
    } else {
      const validation = validateFailureWebhookUrl(
        config.url.trim().replace(URL_TAG_RE, 'x'),
        { allowHttpLocal: undefined }
      )
      if (!validation.ok) {
        issues.push({ path: ['config', 'url'], message: validation.error })
      }
    }
    const headers = parseWebhookHeaders(config.headersRaw)
    if (!headers.ok) {
      issues.push({ path: ['config', 'headersRaw'], message: headers.error })
    }
    if (issues.length > 0) return { ok: false, issues }
    return { ok: true, config }
  }
  const email = normalizeEmailConfig(raw, stored && 'host' in stored ? stored : undefined)
  const validated = validateEmailConfigShape(email)
  if (!validated.ok) {
    for (const issue of validated.issues) {
      issues.push({ path: ['config', issue.field], message: issue.message })
    }
    return { ok: false, issues }
  }
  return { ok: true, config: validated.value }
}

/** Parse stored channel config JSON; null/garbage returns null. */
export function parseChannelConfig(
  type: NotificationChannelType,
  raw: string
): ChannelConfig | null {
  const parsed = parseJson<Record<string, unknown> | null>(raw, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const result = validateChannelConfig(type, parsed)
  return result.ok ? result.config : null
}

export function parseChannelEvents(raw: string): NotificationEventType[] {
  return normalizeNotificationEvents(raw)
}

export function channelIsSubscribed(
  channel: Pick<NotificationChannelRow, 'events'>,
  event: string
): boolean {
  return parseChannelEvents(channel.events).includes(event as NotificationEventType)
}

function safeWebhookUrlForBearer(raw: string): string {
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? `${parsed.protocol}//${parsed.host}`
      : ''
  } catch {
    return ''
  }
}

export function redactChannel(
  row: NotificationChannelRow,
  options: { redactWebhookSecrets?: boolean } = {}
): NotificationChannelView {
  const type = row.type as NotificationChannelType
  const config = parseChannelConfig(type, row.config)
  let redacted: Record<string, unknown> = {}
  let hasPassword = false
  if (type === 'email' && config && 'host' in config) {
    hasPassword = Boolean(config.password)
    const { password: _password, ...rest } = config
    redacted = { ...rest, hasPassword }
  } else if (config && 'url' in config) {
    redacted = options.redactWebhookSecrets
      ? {
          ...config,
          url: safeWebhookUrlForBearer(config.url),
          headersRaw: config.headersRaw ? '***' : '',
          bodyTemplate: config.bodyTemplate ? '***' : '',
        }
      : { ...config }
  } else if (config) {
    redacted = { ...config }
  }
  return {
    id: row.id,
    name: row.name,
    type,
    enabled: row.enabled,
    config: redacted,
    events: parseChannelEvents(row.events),
    hasPassword,
    lastError: row.lastError,
    lastSentAt: row.lastSentAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function listNotificationChannels(
  options: { redactWebhookSecrets?: boolean } = {}
): Promise<NotificationChannelView[]> {
  const rows = await db.query.notificationChannels.findMany({
    orderBy: (channels, { asc }) => [asc(channels.name), asc(channels.id)],
  })
  return rows.map((row) => redactChannel(row, options))
}

export async function getNotificationChannel(
  id: string
): Promise<NotificationChannelRow | null> {
  const row = await db.query.notificationChannels.findFirst({
    where: eq(notificationChannels.id, id),
  })
  return row ?? null
}

export async function createNotificationChannel(
  input: unknown,
  options: { redactWebhookSecrets?: boolean } = {}
): Promise<NotificationChannelView> {
  const parsed = notificationChannelCreateSchema.parse(input) as NotificationChannelCreateInput
  const name = parsed.name.trim()
  if (!name) {
    throw new NotificationChannelValidationError([
      { path: ['name'], message: 'Name is required' },
    ])
  }
  const validated = validateChannelConfig(parsed.type, parsed.config as Record<string, unknown>)
  if (!validated.ok) throw new NotificationChannelValidationError(validated.issues)
  const events = normalizeNotificationEvents(parsed.events ?? undefined)
  const selected =
    parsed.events === undefined
      ? normalizeNotificationEvents([
          'backup.failed',
          'backup.overdue',
          'backup.verify_failed',
          'backup.restore_test_failed',
          'restore.failed',
          'instance.startup_failed',
        ])
      : events
  const now = new Date()
  const id = nanoid()
  const row = {
    id,
    name,
    type: parsed.type,
    enabled: parsed.enabled ?? true,
    config: JSON.stringify(validated.config),
    events: JSON.stringify(selected),
    lastError: null,
    lastSentAt: null,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(notificationChannels).values(row)
  return redactChannel(row, options)
}

export async function updateNotificationChannel(
  id: string,
  input: unknown,
  options: { redactWebhookSecrets?: boolean } = {}
): Promise<NotificationChannelView> {
  const parsed = notificationChannelUpdateSchema.parse(input) as NotificationChannelUpdateInput
  const existing = await getNotificationChannel(id)
  if (!existing) throw new NotificationChannelNotFoundError(id)
  const type = existing.type as NotificationChannelType
  let configJson = existing.config
  if (parsed.config !== undefined) {
    const stored = parseChannelConfig(type, existing.config) ?? undefined
    const validated = validateChannelConfig(
      type,
      parsed.config as Record<string, unknown>,
      stored
    )
    if (!validated.ok) throw new NotificationChannelValidationError(validated.issues)
    configJson = JSON.stringify(validated.config)
  }
  const events =
    parsed.events !== undefined
      ? normalizeNotificationEvents(parsed.events)
      : parseChannelEvents(existing.events)
  const updated = {
    name: parsed.name !== undefined ? parsed.name.trim() : existing.name,
    enabled: parsed.enabled !== undefined ? parsed.enabled : existing.enabled,
    config: configJson,
    events: JSON.stringify(events),
    updatedAt: new Date(),
  }
  await db
    .update(notificationChannels)
    .set(updated)
    .where(eq(notificationChannels.id, id))
  return redactChannel({ ...existing, ...updated }, options)
}

export async function deleteNotificationChannel(id: string): Promise<boolean> {
  const existing = await getNotificationChannel(id)
  if (!existing) return false
  await db.delete(notificationChannels).where(eq(notificationChannels.id, id))
  return true
}

export function channelWebhookConfig(
  config: ChannelConfig
): FailureWebhookConfig | null {
  if (!('url' in config)) return null
  return {
    url: config.url,
    method: config.method,
    headersRaw: config.headersRaw,
    bodyTemplate: config.bodyTemplate,
  }
}

/**
 * Config to use for a Send test: an existing channel (by id) merges omitted
 * fields and keeps a stored email password when the form leaves it blank.
 */
export async function resolveChannelConfigForTest(input: {
  id?: string
  type: NotificationChannelType
  config: Record<string, unknown>
}): Promise<{ ok: true; type: NotificationChannelType; config: ChannelConfig } | { ok: false; issues: Array<{ path: string[]; message: string }> }> {
  let stored: ChannelConfig | undefined
  if (input.id) {
    const row = await getNotificationChannel(input.id)
    if (!row) {
      return { ok: false, issues: [{ path: ['id'], message: 'Channel not found' }] }
    }
    if (row.type !== input.type) {
      return { ok: false, issues: [{ path: ['type'], message: 'Channel type does not match' }] }
    }
    stored = parseChannelConfig(input.type, row.config) ?? undefined
  }
  const validated = validateChannelConfig(input.type, input.config, stored)
  if (!validated.ok) return { ok: false, issues: validated.issues }
  return { ok: true, type: input.type, config: validated.config }
}

export async function recordChannelDelivery(
  id: string,
  result: { ok: boolean; error?: string },
  at: Date = new Date()
): Promise<void> {
  try {
    if (result.ok) {
      await db
        .update(notificationChannels)
        .set({ lastError: null, lastSentAt: at })
        .where(eq(notificationChannels.id, id))
    } else {
      await db
        .update(notificationChannels)
        .set({ lastError: (result.error ?? 'unknown error').slice(0, 500) })
        .where(eq(notificationChannels.id, id))
    }
  } catch {
    // last_error/last_sent_at are informational only.
  }
}

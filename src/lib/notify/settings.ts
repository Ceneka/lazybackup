import { NOTIFICATION_EVENT_LABELS, type NotificationEventType } from './events'

export const PUBLIC_URL_SETTING_KEY = 'publicUrl'
export const INSTANCE_NAME_SETTING_KEY = 'instanceName'
export const FAILURE_WEBHOOK_WARNINGS_KEY = 'failureWebhookWarnings'

export const DEFAULT_INSTANCE_NAME = 'LazyBackup'

export type ParsedPublicUrl =
  | { ok: true; origin: string | null }
  | { ok: false; error: string }

/** `http(s)://host[:port]` only (no path, query, hash or credentials). */
export function parsePublicUrlOrigin(raw: string | null | undefined): ParsedPublicUrl {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, origin: null }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Public URL must be a full http:// or https:// address' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Public URL must use http or https' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Public URL must not include a user name or password' }
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Public URL needs a host name' }
  }
  if (
    (parsed.pathname && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    return {
      ok: false,
      error: 'Public URL must be only the address (scheme and host), without a path',
    }
  }
  return { ok: true, origin: `${parsed.protocol}//${parsed.host}` }
}

export function validatePublicUrlSetting(value: string): string | null {
  const parsed = parsePublicUrlOrigin(value)
  if (!parsed.ok) return `Invalid ${PUBLIC_URL_SETTING_KEY}: ${parsed.error}.`
  return null
}

export function validateInstanceName(value: string): string | null {
  if (value.length > 80) {
    return `Invalid ${INSTANCE_NAME_SETTING_KEY}: use at most 80 characters.`
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `Invalid ${INSTANCE_NAME_SETTING_KEY}: control characters are not allowed.`
  }
  return null
}

/** Setting wins; AUTH_PUBLIC_URL is the fallback; null means no links. */
export function resolvePublicOrigin(
  settingValue: string | null | undefined,
  envValue: string | null | undefined = process.env.AUTH_PUBLIC_URL
): string | null {
  const fromSetting = parsePublicUrlOrigin(settingValue)
  if (fromSetting.ok && fromSetting.origin) return fromSetting.origin
  const fromEnv = parsePublicUrlOrigin(envValue)
  if (fromEnv.ok && fromEnv.origin) return fromEnv.origin
  return null
}

export function resolveInstanceName(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim()
  return trimmed || DEFAULT_INSTANCE_NAME
}

export function parseBooleanSetting(
  raw: string | null | undefined,
  defaultValue: boolean
): boolean {
  const normalized = (raw ?? '').trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  return defaultValue
}

export function eventSubject(event: NotificationEventType): string {
  return NOTIFICATION_EVENT_LABELS[event]
}

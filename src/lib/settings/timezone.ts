import { eq } from 'drizzle-orm'
import { DEFAULT_TIMEZONE, isValidTimezone } from '../cron/format'
import { db } from '../db'
import { settings } from '../db/schema'

const TIMEZONE_SETTING_KEY = 'timezone'

// The scheduler (instrumentation) and the API routes load separate copies of
// this module: a per-module cache would keep the old timezone after an edit.
type GlobalWithTimezone = typeof globalThis & {
  __lazybackupTimezoneCache?: string | null
}
const cache = globalThis as GlobalWithTimezone

export function clearTimezoneCache() {
  cache.__lazybackupTimezoneCache = null
}

/** The stored timezone (default when unset or invalid); throws when it cannot be read. */
export async function loadAppTimezone(): Promise<string> {
  const cached = cache.__lazybackupTimezoneCache
  if (cached && isValidTimezone(cached)) {
    return cached
  }

  const row = await db.query.settings.findFirst({
    where: eq(settings.key, TIMEZONE_SETTING_KEY),
  })
  const value = row?.value?.trim()
  const timezone = value && isValidTimezone(value) ? value : DEFAULT_TIMEZONE
  cache.__lazybackupTimezoneCache = timezone
  return timezone
}

export async function getAppTimezone(): Promise<string> {
  try {
    return await loadAppTimezone()
  } catch (error) {
    // Do not cache the fallback: one failed read must not move every schedule.
    console.error('Failed to read timezone setting:', error)
    return DEFAULT_TIMEZONE
  }
}

export { TIMEZONE_SETTING_KEY }

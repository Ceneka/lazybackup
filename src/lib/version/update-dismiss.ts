import { stripVersionPrefix } from './semver'

/**
 * Remembers the latest version whose dashboard update banner was dismissed.
 * Storing the version (not a boolean) makes the banner come back for every
 * new release.
 */
export const DISMISSED_UPDATE_STORAGE_KEY = 'lazybackup.dismissed-update-version'

/** True only when the stored version matches the offered `latest` version. */
export function isUpdateNoticeDismissed(
  stored: string | null | undefined,
  latest: string | null | undefined
): boolean {
  const storedVersion = stripVersionPrefix(String(stored ?? ''))
  const latestVersion = stripVersionPrefix(String(latest ?? ''))
  if (!storedVersion || !latestVersion) return false
  return storedVersion === latestVersion
}

/** Dismissed version from localStorage; null when unavailable (SSR, privacy mode). */
export function readDismissedUpdateVersion(): string | null {
  try {
    if (typeof window === 'undefined') return null
    return window.localStorage.getItem(DISMISSED_UPDATE_STORAGE_KEY)
  } catch {
    return null
  }
}

/** Persist a dismissal; quota/privacy failures are ignored. */
export function rememberDismissedUpdateVersion(latest: string): void {
  try {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(
      DISMISSED_UPDATE_STORAGE_KEY,
      stripVersionPrefix(latest)
    )
  } catch {
    // Not fatal: the banner simply shows again next visit.
  }
}

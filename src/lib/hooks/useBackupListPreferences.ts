import {
  DEFAULT_BACKUP_LIST_PREFERENCES,
  readBackupListPreferences,
  writeBackupListPreferences,
  type BackupGroupBy,
  type BackupListPreferences,
  type BackupListView,
} from "@/lib/backup/backup-groups"
import { useEffect, useState } from "react"

/**
 * Per-browser backup list preferences (grouping, view, collapsed groups).
 *
 * Renders the defaults first so SSR and the first client render match, then
 * applies the stored values in an effect. Persistence waits until that read
 * happened so defaults never overwrite the stored preference.
 */
export function useBackupListPreferences() {
  const [preferences, setPreferences] = useState<BackupListPreferences>(
    DEFAULT_BACKUP_LIST_PREFERENCES
  )
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    setPreferences(readBackupListPreferences())
    setLoaded(true)
  }, [])

  useEffect(() => {
    if (!loaded) return
    writeBackupListPreferences(preferences)
  }, [loaded, preferences])

  function setGroupBy(groupBy: BackupGroupBy) {
    setPreferences((current) => ({ ...current, groupBy }))
  }

  function setView(view: BackupListView) {
    setPreferences((current) => ({ ...current, view }))
  }

  function toggleGroup(key: string) {
    setPreferences((current) => ({
      ...current,
      collapsedGroups: current.collapsedGroups.includes(key)
        ? current.collapsedGroups.filter((item) => item !== key)
        : [...current.collapsedGroups, key],
    }))
  }

  return { preferences, setGroupBy, setView, toggleGroup }
}

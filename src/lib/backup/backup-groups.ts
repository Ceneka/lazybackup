/**
 * Pure grouping + per-browser view preferences for the backups list.
 * Keep client-safe (no Node-only imports).
 */

import { destinationEndpointName, sourceEndpointName } from './endpoint-display'

export type BackupGrouping = 'source' | 'destination'
export type BackupGroupBy = 'none' | BackupGrouping
export type BackupListView = 'cards' | 'list'

export type BackupGroupSummary = {
  failed: number
  running: number
  overdue: number
  paused: number
}

export type BackupGroup<T> = {
  key: string
  name: string
  backups: T[]
  summary: BackupGroupSummary
}

/** Minimal backup shape needed for grouping (source/destination identity + health). */
export type GroupableBackup = {
  id: string
  name: string
  copyOfConfigId?: string | null
  sourceKind?: 'local' | 'server' | 's3' | 'git' | null
  serverId?: string | null
  sourceS3ProfileId?: string | null
  sourceGitRepoId?: string | null
  destinationKind?: 'local' | 'server' | 's3' | 'peer' | null
  destinationServerId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  server?: { id?: string | null; name: string } | null
  sourceS3Profile?: { id?: string | null; name: string } | null
  sourceGitRepo?: { id?: string | null; name: string } | null
  destinationServer?: { id?: string | null; name: string } | null
  destinationS3Profile?: { id?: string | null; name: string } | null
  destinationPeer?: { id?: string | null; name: string } | null
  enabled: boolean
  overdue?: boolean | null
  latestRun?: { status: string } | null
}

export type BackupListPreferences = {
  groupBy: BackupGroupBy
  view: BackupListView
  collapsedGroups: string[]
}

export const BACKUP_LIST_PREFERENCES_KEY = 'lazybackup.backupsList'

export const DEFAULT_BACKUP_LIST_PREFERENCES: BackupListPreferences = {
  groupBy: 'none',
  view: 'cards',
  collapsedGroups: [],
}

function defaultPreferences(): BackupListPreferences {
  return {
    groupBy: DEFAULT_BACKUP_LIST_PREFERENCES.groupBy,
    view: DEFAULT_BACKUP_LIST_PREFERENCES.view,
    collapsedGroups: [],
  }
}

export function parseBackupGroupBy(value: unknown): BackupGroupBy {
  return value === 'source' || value === 'destination' || value === 'none'
    ? value
    : 'none'
}

export function parseBackupListView(value: unknown): BackupListView {
  return value === 'list' || value === 'cards' ? value : 'cards'
}

/** Parse the stored JSON; any corrupt or unknown value falls back to the default. */
export function parseBackupListPreferences(
  raw: string | null | undefined
): BackupListPreferences {
  if (!raw) return defaultPreferences()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaultPreferences()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return defaultPreferences()
  }
  const record = parsed as Record<string, unknown>
  const collapsedGroups = Array.isArray(record.collapsedGroups)
    ? Array.from(
        new Set(
          record.collapsedGroups.filter(
            (item): item is string => typeof item === 'string' && item.length > 0
          )
        )
      )
    : []
  return {
    groupBy: parseBackupGroupBy(record.groupBy),
    view: parseBackupListView(record.view),
    collapsedGroups,
  }
}

function preferenceStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function readBackupListPreferences(): BackupListPreferences {
  const store = preferenceStorage()
  if (!store) return defaultPreferences()
  try {
    return parseBackupListPreferences(store.getItem(BACKUP_LIST_PREFERENCES_KEY))
  } catch {
    return defaultPreferences()
  }
}

export function writeBackupListPreferences(
  preferences: BackupListPreferences
): void {
  const store = preferenceStorage()
  if (!store) return
  try {
    store.setItem(
      BACKUP_LIST_PREFERENCES_KEY,
      JSON.stringify({
        groupBy: preferences.groupBy,
        view: preferences.view,
        collapsedGroups: preferences.collapsedGroups,
      })
    )
  } catch {
    // Quota/private mode: preferences simply do not persist.
  }
}

export function sourceEndpointGroupKey(backup: GroupableBackup): string {
  const kind = backup.sourceKind || 'server'
  if (kind === 'local') return 'source:local'
  if (kind === 's3') {
    return `source:s3:${backup.sourceS3ProfileId ?? backup.sourceS3Profile?.id ?? ''}`
  }
  if (kind === 'git') {
    return `source:git:${backup.sourceGitRepoId ?? backup.sourceGitRepo?.id ?? ''}`
  }
  return `source:server:${backup.serverId ?? backup.server?.id ?? ''}`
}

export function destinationEndpointGroupKey(backup: GroupableBackup): string {
  const kind = backup.destinationKind || 'local'
  if (kind === 'local') return 'destination:local'
  if (kind === 's3') {
    return `destination:s3:${backup.destinationS3ProfileId ?? backup.destinationS3Profile?.id ?? ''}`
  }
  if (kind === 'peer') {
    return `destination:peer:${backup.destinationPeerId ?? backup.destinationPeer?.id ?? ''}`
  }
  return `destination:server:${backup.destinationServerId ?? backup.destinationServer?.id ?? ''}`
}

type SourceResolution = {
  key: string
  name: string
  /** Immediate parent (in the full list) that this copy should follow, if valid. */
  followParentId: string | null
}

function ownSource(backup: GroupableBackup): { key: string; name: string } {
  return {
    key: sourceEndpointGroupKey(backup),
    name: sourceEndpointName(backup),
  }
}

/**
 * Resolve the source endpoint group for a backup. A linked copy uses its
 * parent's source endpoint (walking the chain in the full list, guarding
 * against cycles and missing parents). If the parent is missing (or the chain
 * is cyclic), fall back to the backup's own source endpoint.
 */
function resolveSourceGroup(
  backup: GroupableBackup,
  allById: ReadonlyMap<string, GroupableBackup>
): SourceResolution {
  if (!backup.copyOfConfigId) {
    return { ...ownSource(backup), followParentId: null }
  }

  const visited = new Set<string>([backup.id])
  let current = backup
  const immediateParentId = backup.copyOfConfigId
  const immediateParentExists = allById.has(immediateParentId)

  while (current.copyOfConfigId) {
    const parentId = current.copyOfConfigId
    if (visited.has(parentId)) {
      // Cycle: fall back to the copy's own endpoint, never follow.
      return { ...ownSource(backup), followParentId: null }
    }
    const parent = allById.get(parentId)
    if (!parent) {
      // Parent chain ends here; this node's own source is the group.
      return {
        ...ownSource(current),
        followParentId:
          current === backup
            ? null
            : immediateParentExists
              ? immediateParentId
              : null,
      }
    }
    visited.add(parent.id)
    current = parent
  }

  return {
    ...ownSource(current),
    followParentId:
      current === backup
        ? null
        : immediateParentExists
          ? immediateParentId
          : null,
  }
}

type GroupEntry<T> = {
  backup: T
  followParentId: string | null
}

/**
 * Keep incoming order, except moves copies directly after their parent (when
 * the parent is in the same group and visible). Children keep incoming order.
 */
function orderEntriesWithCopies<T extends GroupableBackup>(
  entries: GroupEntry<T>[]
): T[] {
  const byId = new Map(entries.map((entry) => [entry.backup.id, entry]))
  const children = new Map<string, GroupEntry<T>[]>()
  const attached = new Set<string>()

  for (const entry of entries) {
    const parentId = entry.followParentId
    if (!parentId || parentId === entry.backup.id) continue
    if (!byId.has(parentId)) continue
    const list = children.get(parentId) ?? []
    list.push(entry)
    children.set(parentId, list)
    attached.add(entry.backup.id)
  }

  const ordered: T[] = []
  const emitted = new Set<string>()
  const visit = (entry: GroupEntry<T>) => {
    if (emitted.has(entry.backup.id)) return
    emitted.add(entry.backup.id)
    ordered.push(entry.backup)
    for (const child of children.get(entry.backup.id) ?? []) {
      visit(child)
    }
  }

  for (const entry of entries) {
    if (attached.has(entry.backup.id)) continue
    visit(entry)
  }
  // Safety net for any unexpected cycle in the parent links.
  for (const entry of entries) visit(entry)

  return ordered
}

function summarize<T extends GroupableBackup>(backups: T[]): BackupGroupSummary {
  const summary: BackupGroupSummary = {
    failed: 0,
    running: 0,
    overdue: 0,
    paused: 0,
  }
  for (const backup of backups) {
    if (backup.latestRun?.status === 'failed') summary.failed += 1
    if (backup.latestRun?.status === 'running') summary.running += 1
    if (backup.overdue) summary.overdue += 1
    if (!backup.enabled) summary.paused += 1
  }
  return summary
}

/**
 * Group backups by source or destination endpoint identity.
 *
 * `backups` is the list to display (search/status filtered); `allBackups`
 * (defaults to `backups`) is the full list used to resolve a linked copy's
 * parent even when the parent itself is filtered out.
 */
export function groupBackups<T extends GroupableBackup>(
  backups: readonly T[],
  groupBy: BackupGrouping,
  allBackups: readonly T[] = backups
): BackupGroup<T>[] {
  if (backups.length === 0) return []

  const allById = new Map<string, GroupableBackup>()
  for (const backup of allBackups) {
    allById.set(backup.id, backup)
  }

  type PendingGroup = { key: string; name: string; entries: GroupEntry<T>[] }
  const pending = new Map<string, PendingGroup>()

  for (const backup of backups) {
    if (groupBy === 'source') {
      const resolved = resolveSourceGroup(backup, allById)
      let group = pending.get(resolved.key)
      if (!group) {
        group = { key: resolved.key, name: resolved.name, entries: [] }
        pending.set(resolved.key, group)
      }
      group.entries.push({ backup, followParentId: resolved.followParentId })
    } else {
      const key = destinationEndpointGroupKey(backup)
      let group = pending.get(key)
      if (!group) {
        group = {
          key,
          name: destinationEndpointName(backup),
          entries: [],
        }
        pending.set(key, group)
      }
      group.entries.push({ backup, followParentId: null })
    }
  }

  const groups: BackupGroup<T>[] = []
  for (const group of pending.values()) {
    const ordered =
      groupBy === 'source'
        ? orderEntriesWithCopies(group.entries)
        : group.entries.map((entry) => entry.backup)
    groups.push({
      key: group.key,
      name: group.name,
      backups: ordered,
      summary: summarize(ordered),
    })
  }

  groups.sort((a, b) => {
    const byName = a.name.localeCompare(b.name, undefined, {
      sensitivity: 'base',
    })
    if (byName !== 0) return byName
    return a.key.localeCompare(b.key)
  })

  return groups
}

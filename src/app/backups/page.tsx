"use client"

import { BackupListGroup } from "@/components/backup-list-group"
import {
  BackupBadges,
  BackupList,
  BackupListItem,
  backupNextRunText,
  buildBackupOverflowItems,
  type BackupListContext,
  type QueuedRunInfo,
} from "@/components/backup-list-item"
import { BackupRecipesEmpty } from "@/components/backup-recipes-empty"
import { PageHeader, PageLayout } from "@/components/page-layout"
import { RecentRunsStrip } from "@/components/recent-runs-strip"
import { ResourceListCard } from "@/components/resource-list-card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { QueryState } from "@/components/ui/query-state"
import { NativeSelect } from "@/components/ui/select"
import {
  groupBackups,
  parseBackupGroupBy,
} from "@/lib/backup/backup-groups"
import { destinationEndpointKey } from "@/lib/backup/destination"
import {
  destinationEndpointName,
  sourceEndpointName,
  sourcePathLabel,
  sourceTypeLabel,
} from "@/lib/backup/endpoint-display"
import {
  useBackups,
  useDeleteBackup,
  useToggleBackup,
  type Backup,
} from "@/lib/hooks/useBackups"
import { useBackupListPreferences } from "@/lib/hooks/useBackupListPreferences"
import { usePeers } from "@/lib/hooks/usePeers"
import { useStatus } from "@/lib/hooks/useStatus"
import { useResourceQuickActions } from "@/lib/resource-actions"
import {
  CalendarIcon,
  FolderIcon,
  LayoutGridIcon,
  ListIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useMemo, useState } from "react"

function endpointShort(backup: Backup, side: "from" | "to"): string {
  if (side === "from") {
    return `${sourceEndpointName(backup)}:${sourcePathLabel(backup)}`
  }
  return `${destinationEndpointName(backup)}:${backup.destinationPath}`
}

const STATUS_FILTERS = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "failed", label: "Failed" },
] as const

type StatusFilter = (typeof STATUS_FILTERS)[number]["value"]

function parseStatusFilter(value: string | null): StatusFilter {
  return value === "active" || value === "paused" || value === "failed"
    ? value
    : "all"
}

function matchesStatusFilter(backup: Backup, filter: StatusFilter): boolean {
  if (filter === "active") return backup.enabled
  if (filter === "paused") return !backup.enabled
  if (filter === "failed") return backup.latestRun?.status === "failed"
  return true
}

function BackupsPageContent() {
  const query = useBackups()
  const peersQuery = usePeers()
  const statusQuery = useStatus()
  const peers = peersQuery.data?.peers ?? []
  const actions = useResourceQuickActions()
  const deleteBackup = useDeleteBackup()
  const toggleBackup = useToggleBackup()
  const { preferences, setGroupBy, setView, toggleGroup } =
    useBackupListPreferences()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const [search, setSearch] = useState(() => searchParams.get("q") ?? "")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() =>
    parseStatusFilter(searchParams.get("status"))
  )
  const searchTrimmed = search.trim()

  // Scheduled/catch-up/retry runs waiting for a free slot (GET /api/status,
  // refreshed every 60 s and on backup events).
  const queuedByConfigId = useMemo(() => {
    const map = new Map<string, QueuedRunInfo>()
    for (const item of statusQuery.data?.queuedRuns ?? []) {
      map.set(item.configId, item)
    }
    return map
  }, [statusQuery.data])

  // Follow URL changes (bookmarks, browser back/forward) into local state.
  useEffect(() => {
    const q = searchParams.get("q") ?? ""
    setSearch((current) => (current === q ? current : q))
  }, [searchParams])

  useEffect(() => {
    const next = parseStatusFilter(searchParams.get("status"))
    setStatusFilter((current) => (current === next ? current : next))
  }, [searchParams])

  // Keep search/status in the URL so a filtered list can be shared or restored.
  useEffect(() => {
    const params = new URLSearchParams(searchParams.toString())
    if (searchTrimmed) params.set("q", searchTrimmed)
    else params.delete("q")
    if (statusFilter !== "all") params.set("status", statusFilter)
    else params.delete("status")

    const next = params.toString()
    if (next === searchParams.toString()) return

    const handle = window.setTimeout(() => {
      router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
    }, 250)
    return () => window.clearTimeout(handle)
  }, [searchTrimmed, statusFilter, searchParams, pathname, router])

  /**
   * Enabled configs that write to the same endpoint are flagged with the name
   * of the other backup. Disabled configs do not produce a warning (and peer
   * IDs are part of the key so two different Bro peers never collide).
   */
  const duplicateDestinations = useMemo(() => {
    const conflicts = new Map<string, string[]>()
    const backups = query.data
    if (!backups?.length) return conflicts

    const byKey = new Map<string, { id: string; name: string }[]>()
    for (const backup of backups) {
      if (!backup.enabled) continue
      const key = destinationEndpointKey({
        destinationKind: backup.destinationKind,
        destinationServerId: backup.destinationServerId,
        destinationS3ProfileId: backup.destinationS3ProfileId,
        destinationPeerId: backup.destinationPeerId,
        destinationServer: backup.destinationServer ?? null,
        destinationS3Profile: backup.destinationS3Profile ?? null,
        destinationPath: backup.destinationPath,
      })
      const list = byKey.get(key) ?? []
      list.push({ id: backup.id, name: backup.name })
      byKey.set(key, list)
    }

    for (const list of byKey.values()) {
      if (list.length < 2) continue
      for (const backup of list) {
        conflicts.set(
          backup.id,
          list.filter((other) => other.id !== backup.id).map((other) => other.name)
        )
      }
    }
    return conflicts
  }, [query.data])

  // Client-side search: name, endpoints, paths, source type, schedule
  const visibleBackups = useMemo(() => {
    const backups = query.data
    if (!backups) return []
    const terms = searchTrimmed.toLowerCase().split(/\s+/).filter(Boolean)

    return backups.filter((backup) => {
      if (!matchesStatusFilter(backup, statusFilter)) return false
      if (terms.length === 0) return true

      const haystack = [
        backup.name,
        endpointShort(backup, "from"),
        endpointShort(backup, "to"),
        sourceTypeLabel(backup),
        backup.sourcePath,
        backup.destinationPath,
        backup.schedule,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  }, [query.data, searchTrimmed, statusFilter])

  const groups = useMemo(() => {
    const groupBy = preferences.groupBy
    if (groupBy === "none") return null
    return groupBackups(visibleBackups, groupBy, query.data ?? [])
  }, [visibleBackups, preferences.groupBy, query.data])

  const filtersActive = Boolean(searchTrimmed) || statusFilter !== "all"
  const clearFilters = () => {
    setSearch("")
    setStatusFilter("all")
  }

  const listContext: BackupListContext = {
    actions,
    toggleBackup,
    deleteBackup,
    peers,
  }

  const renderCard = (backup: Backup) => {
    const duplicateNames = duplicateDestinations.get(backup.id) ?? []
    const queued = queuedByConfigId.get(backup.id)

    return (
      <ResourceListCard
        key={backup.id}
        href={`/backups/${backup.id}`}
        editHref={`/backups/${backup.id}/edit`}
        hint={`${endpointShort(backup, "from")} → ${endpointShort(backup, "to")}`}
        icon={FolderIcon}
        title={backup.name}
        badges={
          <BackupBadges
            backup={backup}
            allBackups={query.data}
            duplicateNames={duplicateNames}
            queued={queued}
          />
        }
        overflow={buildBackupOverflowItems(backup, listContext)}
        flash={actions.flashFor(`backup:${backup.id}`)}
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <dt>From</dt>
          <dd className="truncate">
            <span className="text-foreground">{sourceEndpointName(backup)}</span>{" "}
            {sourcePathLabel(backup)}
          </dd>
          <dt>To</dt>
          <dd className="truncate">
            <span className="text-foreground">{destinationEndpointName(backup)}</span>{" "}
            {backup.destinationPath}
          </dd>
        </dl>
        <p className="mt-2 text-xs">
          <span className="inline-flex items-center gap-1.5">
            <CalendarIcon className="size-3.5 shrink-0" />
            {backupNextRunText(backup, query.data)}
          </span>
        </p>
        <RecentRunsStrip runs={backup.recentRuns ?? []} fill className="pointer-events-auto mt-3" />
      </ResourceListCard>
    )
  }

  const renderBackups = (items: Backup[]) => {
    if (preferences.view === "list") {
      return (
        <BackupList>
          {items.map((backup) => (
            <BackupListItem
              key={backup.id}
              backup={backup}
              allBackups={query.data}
              duplicateNames={duplicateDestinations.get(backup.id) ?? []}
              queued={queuedByConfigId.get(backup.id)}
              context={listContext}
            />
          ))}
        </BackupList>
      )
    }
    return (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        {items.map(renderCard)}
      </div>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title="Backup Configurations"
        actions={
          <Button asChild>
            <Link href="/backups/new">
              <PlusIcon />
              Add Backup
            </Link>
          </Button>
        }
      />

      {query.data && query.data.length > 0 && (
        <div className="space-y-2">
          <div className="relative">
            <SearchIcon className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              type="search"
              placeholder="Search by name, server, or path..."
              className="pl-8 pr-9 [&::-webkit-search-cancel-button]:hidden"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search backups"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-0 top-0 inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <XIcon className="h-4 w-4" />
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((filter) => (
              <Button
                key={filter.value}
                type="button"
                size="sm"
                variant={statusFilter === filter.value ? "default" : "outline"}
                className="min-w-11 px-3 text-xs md:h-7"
                aria-pressed={statusFilter === filter.value}
                onClick={() => setStatusFilter(filter.value)}
              >
                {filter.label}
              </Button>
            ))}
            <div className="flex w-full flex-wrap items-center gap-1.5 sm:ml-auto sm:w-auto">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="backups-group-by"
                  className="shrink-0 text-xs text-muted-foreground"
                >
                  Group by
                </label>
                <NativeSelect
                  id="backups-group-by"
                  className="w-36"
                  value={preferences.groupBy}
                  onChange={(event) =>
                    setGroupBy(parseBackupGroupBy(event.target.value))
                  }
                >
                  <option value="none">None</option>
                  <option value="source">Source</option>
                  <option value="destination">Destination</option>
                </NativeSelect>
              </div>
              <div className="flex items-center gap-0.5" role="group" aria-label="Layout">
                <Button
                  type="button"
                  size="sm"
                  variant={preferences.view === "cards" ? "default" : "outline"}
                  className="px-2 md:h-7"
                  aria-label="Card view"
                  aria-pressed={preferences.view === "cards"}
                  title="Card view"
                  onClick={() => setView("cards")}
                >
                  <LayoutGridIcon aria-hidden />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={preferences.view === "list" ? "default" : "outline"}
                  className="px-2 md:h-7"
                  aria-label="List view"
                  aria-pressed={preferences.view === "list"}
                  title="List view"
                  onClick={() => setView("list")}
                >
                  <ListIcon aria-hidden />
                </Button>
              </div>
              {filtersActive && (
                <p className="ml-auto text-xs tabular-nums text-muted-foreground">
                  {visibleBackups.length} of {query.data.length} backups
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      <QueryState
        query={query}
        dataLabel="backup configurations"
        errorIcon={<FolderIcon className="size-8 text-destructive" />}
        isDataEmpty={() => false}
      >
        {query.data && query.data.length === 0 && <BackupRecipesEmpty />}
        {query.data && query.data.length > 0 && visibleBackups.length === 0 && (
          <div className="rounded-lg border border-dashed py-12 text-center">
            <p className="text-sm text-muted-foreground">No backups match the current filters.</p>
            <Button type="button" variant="link" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        )}
        {visibleBackups.length > 0 &&
          (groups ? (
            <div className="space-y-4">
              {groups.map((group) => (
                <BackupListGroup
                  key={group.key}
                  group={group}
                  expanded={
                    filtersActive ||
                    !preferences.collapsedGroups.includes(group.key)
                  }
                  toggleDisabled={filtersActive}
                  onToggle={() => toggleGroup(group.key)}
                >
                  {renderBackups(group.backups)}
                </BackupListGroup>
              ))}
            </div>
          ) : (
            renderBackups(visibleBackups)
          ))}
      </QueryState>
    </PageLayout>
  )
}

export default function BackupsPage() {
  return (
    <Suspense fallback={null}>
      <BackupsPageContent />
    </Suspense>
  )
}

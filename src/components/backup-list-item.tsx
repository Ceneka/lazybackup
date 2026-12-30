"use client"

import { Badge } from "@/components/ui/badge"
import { RecentRunsStrip } from "@/components/recent-runs-strip"
import { ResourceQuickActionBar, backupOverflowItems } from "@/components/resource-overflow"
import type { OverflowItem } from "@/components/overflow-menu"
import { destinationEndpointName, sourceEndpointName, sourcePathLabel } from "@/lib/backup/endpoint-display"
import { formatRelativeTime, pickActiveRunningRun } from "@/lib/backup/run-status"
import type { Backup, useDeleteBackup, useToggleBackup } from "@/lib/hooks/useBackups"
import type { useResourceQuickActions } from "@/lib/resource-actions"
import { friendNamesForPeerDestinations, type FriendPeerLike } from "@/lib/peer/friend-copy"
import { cn } from "@/lib/utils"
import {
  CalendarIcon,
  CheckCircle2Icon,
  ClockIcon,
  FolderIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react"
import Link from "next/link"
import type { ReactNode } from "react"

export const QUEUE_REASON_LABEL = {
  schedule: "scheduled run",
  "catch-up": "startup catch-up",
  retry: "automatic retry",
} as const

export type QueuedRunInfo = {
  name: string
  queuedAt: string
  reason: keyof typeof QUEUE_REASON_LABEL
}

export type BackupListContext = {
  actions: ReturnType<typeof useResourceQuickActions>
  toggleBackup: ReturnType<typeof useToggleBackup>
  deleteBackup: ReturnType<typeof useDeleteBackup>
  peers: readonly FriendPeerLike[]
}

const RUN_STATUS_LABEL = {
  success: "Success",
  failed: "Failed",
  running: "Running",
} as const

const RUN_STATUS_TONE = {
  success: "success",
  failed: "destructive",
  running: "info",
} as const

function RunStatusBadge({ run }: { run: Backup["latestRun"] }) {
  if (!run) {
    return <Badge variant="muted">Never run</Badge>
  }

  const Icon =
    run.status === "success"
      ? CheckCircle2Icon
      : run.status === "failed"
        ? XCircleIcon
        : Loader2Icon

  return (
    <Badge variant={RUN_STATUS_TONE[run.status]} className="gap-1">
      <Icon
        className={cn("h-3 w-3", run.status === "running" && "animate-spin")}
        aria-hidden
      />
      {RUN_STATUS_LABEL[run.status]} · {formatRelativeTime(run.startTime)}
    </Badge>
  )
}

export function parentNameForBackup(
  backup: Backup,
  allBackups?: readonly Backup[] | null
): string {
  return (
    backup.parentName ||
    allBackups?.find((item) => item.id === backup.copyOfConfigId)?.name ||
    "parent"
  )
}

export function backupNextRunText(
  backup: Backup,
  allBackups?: readonly Backup[] | null
): string {
  if (backup.copyOfConfigId) {
    return backup.enabled
      ? `Runs after ${parentNameForBackup(backup, allBackups)}`
      : "Paused"
  }
  if (!backup.enabled) return "Paused"
  if (backup.nextRunFormatted) return `Next ${backup.nextRunFormatted}`
  return "No next run"
}

export function BackupBadges({
  backup,
  allBackups,
  duplicateNames,
  queued,
  showActive = true,
}: {
  backup: Backup
  allBackups?: readonly Backup[] | null
  duplicateNames: readonly string[]
  queued?: QueuedRunInfo | null
  /** Cards show Active/Paused; compact list rows omit the plain Active badge. */
  showActive?: boolean
}) {
  return (
    <>
      {showActive ? (
        <Badge variant={backup.enabled ? "success" : "muted"}>
          {backup.enabled ? "Active" : "Paused"}
        </Badge>
      ) : !backup.enabled ? (
        <Badge variant="muted">Paused</Badge>
      ) : null}
      {queued ? (
        <Badge
          variant="info"
          className="pointer-events-auto gap-1"
          title={`Waiting for a free run slot — ${QUEUE_REASON_LABEL[queued.reason]} queued at ${queued.queuedAt}`}
        >
          <ClockIcon className="h-3 w-3" aria-hidden />
          Queued
        </Badge>
      ) : null}
      <RunStatusBadge run={backup.latestRun} />
      {backup.copyOfConfigId ? (
        <Badge
          variant="info"
          className="pointer-events-auto"
          title="Linked copy: runs after its parent backup"
        >
          Copy of {parentNameForBackup(backup, allBackups)}
        </Badge>
      ) : null}
      {backup.overdue ? (
        <Badge
          variant="warning"
          className="pointer-events-auto"
          title="No run finished within the last scheduled interval (+2h grace). Was LazyBackup offline?"
        >
          Overdue
        </Badge>
      ) : null}
      {backup.lastValidation && !backup.lastValidation.ok ? (
        <Badge
          variant="warning"
          className="pointer-events-auto"
          title="The last validation found problems — open the backup for details."
        >
          Validation failed
        </Badge>
      ) : null}
      {duplicateNames.length > 0 ? (
        <Badge
          variant="warning"
          className="pointer-events-auto"
          title={`Same destination as: ${duplicateNames.join(", ")}`}
        >
          Shared destination
        </Badge>
      ) : null}
    </>
  )
}

export function buildBackupOverflowItems(
  backup: Backup,
  context: BackupListContext
): OverflowItem[] {
  const { actions, toggleBackup, deleteBackup, peers } = context
  return backupOverflowItems({
    id: backup.id,
    name: backup.name,
    enabled: backup.enabled,
    running: backup.latestRun
      ? Boolean(pickActiveRunningRun([backup.latestRun]))
      : false,
    linkedCopyNames: (backup.copies ?? []).map((copy) => copy.name),
    deleteFriendNames: friendNamesForPeerDestinations(peers, [
      backup,
      ...(backup.copies ?? []),
    ]),
    actions,
    onToggle: () => toggleBackup.mutate(backup.id),
    isToggling: toggleBackup.isPending && toggleBackup.variables === backup.id,
    onDelete: () => deleteBackup.mutate(backup.id),
    isDeleting: deleteBackup.isPending && deleteBackup.variables === backup.id,
  })
}

export function BackupList({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      {children}
    </div>
  )
}

export function BackupListItem({
  backup,
  allBackups,
  duplicateNames,
  queued,
  context,
}: {
  backup: Backup
  allBackups?: readonly Backup[] | null
  duplicateNames: readonly string[]
  queued?: QueuedRunInfo | null
  context: BackupListContext
}) {
  const from = `${sourceEndpointName(backup)}:${sourcePathLabel(backup)}`
  const to = `${destinationEndpointName(backup)}:${backup.destinationPath}`
  const overflow = buildBackupOverflowItems(backup, context)
  const nextRun = backupNextRunText(backup, allBackups)

  return (
    <div className="group relative flex flex-col gap-1.5 px-3 py-2.5 transition-colors hover:bg-accent/30 sm:flex-row sm:items-center sm:gap-3">
      <Link
        href={`/backups/${backup.id}`}
        className="absolute inset-0 z-0 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        aria-label={backup.name}
        title={`${from} → ${to}`}
      />
      {/* Clicks on the content fall through to the row link; only actions catch them. */}
      <div className="pointer-events-none relative z-10 min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
          <h3 className="truncate font-semibold" title={backup.name}>
            {backup.name}
          </h3>
        </div>
        <p className="truncate text-xs text-muted-foreground" title={`${from} → ${to}`}>
          <span className="text-foreground">{sourceEndpointName(backup)}</span>{" "}
          {sourcePathLabel(backup)}
          {" → "}
          <span className="text-foreground">{destinationEndpointName(backup)}</span>{" "}
          {backup.destinationPath}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          <BackupBadges
            backup={backup}
            allBackups={allBackups}
            duplicateNames={duplicateNames}
            queued={queued}
            showActive={false}
          />
        </div>
      </div>
      <RecentRunsStrip runs={backup.recentRuns ?? []} className="relative z-10" />
      <div className="pointer-events-none relative z-10 flex shrink-0 items-center justify-between gap-2 sm:justify-end sm:gap-3 lg:w-64">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <CalendarIcon className="size-3.5 shrink-0" />
          <span className="truncate" title={nextRun}>
            {nextRun}
          </span>
        </span>
        <div className="pointer-events-auto shrink-0">
          <ResourceQuickActionBar
            editHref={`/backups/${backup.id}/edit`}
            editLabel={`Edit ${backup.name}`}
            overflow={overflow}
            flash={context.actions.flashFor(`backup:${backup.id}`)}
          />
        </div>
      </div>
    </div>
  )
}

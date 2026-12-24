"use client"

import { HistoryRestoreButton } from "@/components/history-restore-button"
import { ArtifactDamageBadge } from "@/components/artifact-damage-badge"
import { CancelRunButton } from "@/components/history-cancel-button"
import { HistoryRetryBadge } from "@/components/history-retry-badge"
import { DeliveryBadge } from "@/components/peer/delivery-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  destinationEndpointName,
  sourceEndpointName,
} from "@/lib/backup/endpoint-display"
import {
  canRestoreBackup,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import {
  deliveryErrorFor,
  deriveDeliveryState,
  historyDisplayStats,
  peerIdForHistoryRow,
} from "@/lib/backup/delivery-state"
import type { ArtifactDamage } from "@/lib/backup/artifact-damage"
import { formatCount, formatDuration } from "@/lib/format/duration"
import { usePeers, type PeerSummary } from "@/lib/hooks/usePeers"
import { historyDeleteCopy, resolveFriendName } from "@/lib/peer/friend-copy"
import { cn, formatBytes } from "@/lib/utils"
import { format } from "date-fns"
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  CircleIcon,
  ClockIcon,
  ExternalLinkIcon,
  TrashIcon,
  XCircleIcon,
} from "lucide-react"
import Link from "next/link"

export type HistoryListItem = {
  id: string
  startTime: string
  endTime?: string | null
  status: string
  fileCount?: number | null
  totalSize?: number | null
  transferredSize?: number | null
  logOutput?: string | null
  mailboxPending?: boolean
  /** Contract C4 — optional until the delivery/reporting task lands. */
  deliveryState?: string | null
  deliveryError?: string | null
  mailboxError?: string | null
  /** Scheduled-run retry lifecycle for failed rows. */
  retryState?: "pending" | "scheduled" | "recovered" | "exhausted" | null
  retryAt?: string | null
  recoveredByHistoryId?: string | null
  artifactDamage?: ArtifactDamage | null
  artifactPath?: string | null
  artifactRemoved?: boolean | null
  /** Server→server only: direct (ephemeral key) or relay (through this host). */
  transferMode?: "direct" | "relay" | null
  transferModeReason?: string | null
  backupConfig?: {
    id?: string
    name?: string | null
    sourceKind?: "local" | "server" | "s3" | "git" | null
    sourceType?:
      | "path"
      | "docker_volume"
      | "database"
      | "lazybackup_instance"
      | "git_repo"
      | null
    sourcePath?: string | null
    destinationKind?: "local" | "server" | "s3" | "peer" | null
    destinationPath?: string | null
    destinationPeerId?: string | null
    destinationPeer?: {
      id?: string | null
      name: string
      kind?: "lazybro" | "lazybackup" | null
      remoteBaseUrl?: string | null
      online?: boolean | null
      lastSeenAt?: string | null
    } | null
    dbEngine?: string | null
    server?: { id?: string | null; name: string } | null
    destinationServer?: {
      id?: string | null
      name: string
      authType?: string | null
    } | null
    sourceS3Profile?: { name: string } | null
    destinationS3Profile?: { name: string } | null
    sourceGitRepo?: { name: string } | null
  } | null
}

export function historyFriendName(
  item: HistoryListItem,
  peers: readonly PeerSummary[] | undefined
): string {
  return resolveFriendName(
    peers,
    peerIdForHistoryRow({
      artifactPath: item.artifactPath,
      destinationPeerId: item.backupConfig?.destinationPeerId,
      destinationPeer: item.backupConfig?.destinationPeer,
    })
  )
}

function historyDeliveryState(item: HistoryListItem) {
  return deriveDeliveryState({
    status: item.status,
    deliveryState: item.deliveryState,
    mailboxPending: item.mailboxPending,
    deliveryError: item.deliveryError,
    mailboxError: item.mailboxError,
    artifactPath: item.artifactPath,
    artifactRemoved: item.artifactRemoved,
    destinationKind: item.backupConfig?.destinationKind,
  })
}

function runStatusBadge(status: string) {
  if (status === "running") {
    return (
      <Badge variant="info" className="gap-1">
        <ClockIcon className="h-3 w-3" aria-hidden />
        Running
      </Badge>
    )
  }
  if (status === "success") {
    return (
      <Badge variant="success" className="gap-1">
        <CheckCircle2Icon className="h-3 w-3" aria-hidden />
        Success
      </Badge>
    )
  }
  if (status === "failed") {
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircleIcon className="h-3 w-3" aria-hidden />
        Failed
      </Badge>
    )
  }
  return (
    <Badge variant="muted" className="gap-1 capitalize">
      <CircleIcon className="h-3 w-3" aria-hidden />
      {status}
    </Badge>
  )
}

function transferModeBadge(item: HistoryListItem) {
  if (!item.transferMode) return null
  const direct = item.transferMode === "direct"
  return (
    <Badge
      variant={direct ? "success" : "muted"}
      title={item.transferModeReason || undefined}
    >
      {direct ? "Direct" : "Relay"}
    </Badge>
  )
}

function statusBadge(item: HistoryListItem, peers: readonly PeerSummary[]) {
  const state = historyDeliveryState(item)
  if (state) {
    return (
      <div className="flex max-w-full flex-wrap items-center gap-1">
        <DeliveryBadge
          state={state}
          friendName={historyFriendName(item, peers)}
          className="lg:max-w-44 2xl:max-w-56"
          error={deliveryErrorFor({
            deliveryError: item.deliveryError,
            mailboxError: item.mailboxError,
          })}
        />
        {item.artifactDamage ? (
          <ArtifactDamageBadge damage={item.artifactDamage} />
        ) : null}
      </div>
    )
  }
  return (
    <div className="flex max-w-full flex-wrap items-center gap-1">
      {runStatusBadge(item.status)}
      <HistoryRetryBadge
        retryState={item.retryState}
        retryAt={item.retryAt}
        recoveredByHistoryId={item.recoveredByHistoryId}
      />
      {item.artifactDamage ? (
        <ArtifactDamageBadge damage={item.artifactDamage} />
      ) : null}
      {transferModeBadge(item)}
    </div>
  )
}

function endpointsLabel(item: HistoryListItem): string {
  const config = item.backupConfig
  if (!config) return "—"
  return `${sourceEndpointName(config)} → ${destinationEndpointName(config)}`
}

function durationLabel(item: HistoryListItem) {
  if (!item.endTime) {
    return (
      <span className="text-muted-foreground">
        {item.status === "running" ? "In progress" : "—"}
      </span>
    )
  }
  const start = new Date(item.startTime).getTime()
  const end = new Date(item.endTime).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return <span className="text-muted-foreground">—</span>
  }
  return (
    <span title={`${format(new Date(start), "PPpp")} – ${format(new Date(end), "PPpp")}`}>
      {formatDuration(end - start)}
    </span>
  )
}

function historyDetailHref(id: string, returnQuery?: string): string {
  if (!returnQuery) return `/history/${id}`
  return `/history/${id}?returnTo=${encodeURIComponent(`/history?${returnQuery}`)}`
}

function historyStats(item: HistoryListItem) {
  return historyDisplayStats({
    fileCount: item.fileCount,
    totalSize: item.totalSize,
    artifactPath: item.artifactPath,
    logOutput: item.logOutput,
  })
}

function filesText(item: HistoryListItem, filesLabel: string | null): string {
  if (item.fileCount != null && (!filesLabel || filesLabel === String(item.fileCount))) {
    return formatCount(item.fileCount)
  }
  return filesLabel ?? "—"
}

function startedLabel(startTime: string): string {
  const date = new Date(startTime)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return format(date, sameYear ? "MMM d, h:mm a" : "MMM d, yyyy, h:mm a")
}

/** One line of icon buttons; the names live in aria-label and title. */
function HistoryEntryActions({
  item,
  peers,
  isDeleting,
  deletingId,
  onDelete,
  returnQuery,
  className,
  buttonClassName,
  showOpen = true,
}: {
  item: HistoryListItem
  peers: readonly PeerSummary[]
  isDeleting: boolean
  deletingId: string | null
  onDelete: (id: string) => void
  returnQuery?: string
  className?: string
  buttonClassName?: string
  /** Off where the whole card already opens the run. */
  showOpen?: boolean
}) {
  const showRestore = canRestoreBackup(restoreEligibilityFromHistory(item))
  const isRunning = item.status === "running"
  const deleteCopy = historyDeleteCopy({
    artifactPath: item.artifactPath,
    artifactRemoved: item.artifactRemoved,
    friendName: historyFriendName(item, peers),
  })
  return (
    <div className={cn("flex items-center gap-0.5", className)}>
      {isRunning ? (
        <CancelRunButton
          historyId={item.id}
          size={showOpen ? "icon" : "sm"}
          variant={showOpen ? "ghost" : "outline"}
          className={showOpen ? buttonClassName : undefined}
        />
      ) : null}
      {showRestore && (
        <HistoryRestoreButton entry={item} size="icon" className={buttonClassName} />
      )}
      {showOpen ? (
        <Button variant="ghost" size="icon" className={buttonClassName} asChild>
          <Link
            href={historyDetailHref(item.id, returnQuery)}
            aria-label="Open"
            title="Open"
          >
            <ExternalLinkIcon />
          </Link>
        </Button>
      ) : null}
      <DeleteConfirmationDialog
        title={deleteCopy.title}
        description={deleteCopy.description}
        isDeleting={isDeleting && deletingId === item.id}
        buttonText="Delete"
        onDelete={() => onDelete(item.id)}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("text-destructive hover:text-destructive", buttonClassName)}
          aria-label="Delete"
          title="Delete"
        >
          <TrashIcon />
        </Button>
      </DeleteConfirmationDialog>
    </div>
  )
}

function HistoryCards({
  items,
  peers,
  isDeleting,
  deletingId,
  onDelete,
  returnQuery,
}: {
  items: HistoryListItem[]
  peers: readonly PeerSummary[]
  isDeleting: boolean
  deletingId: string | null
  onDelete: (id: string) => void
  returnQuery?: string
}) {
  return (
    <div className="space-y-2 lg:hidden">
      {items.map((item) => {
        const stats = historyStats(item)
        const size = stats.sizeBytes != null ? formatBytes(stats.sizeBytes) : null
        return (
          <div
            key={item.id}
            className="relative rounded-lg border bg-card p-3 shadow-xs"
          >
            <Link
              href={historyDetailHref(item.id, returnQuery)}
              className="absolute inset-0 z-0 rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              aria-label={`Open ${item.backupConfig?.name || "backup"} history`}
            />
            <div className="pointer-events-none relative z-10 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <p className="max-w-full truncate text-sm font-medium">
                  {item.backupConfig?.name || "Unknown"}
                </p>
                {statusBadge(item, peers)}
              </div>
              <p className="mt-1 truncate text-xs text-muted-foreground">
                {endpointsLabel(item)}
              </p>
              <div className="-mr-1.5 -mb-1.5 flex min-h-9 items-center justify-between gap-2">
                <p className="min-w-0 text-xs text-muted-foreground">
                  <time
                    dateTime={item.startTime}
                    title={format(new Date(item.startTime), "PPpp")}
                    suppressHydrationWarning
                  >
                    {startedLabel(item.startTime)}
                  </time>
                  {" · "}
                  {durationLabel(item)}
                  {size ? ` · ${size}` : ""}
                </p>
                <HistoryEntryActions
                  item={item}
                  peers={peers}
                  isDeleting={isDeleting}
                  deletingId={deletingId}
                  onDelete={onDelete}
                  returnQuery={returnQuery}
                  className="pointer-events-auto shrink-0"
                  showOpen={false}
                />
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function HistoryTable({
  items,
  peers,
  isDeleting,
  deletingId,
  onDelete,
  returnQuery,
}: {
  items: HistoryListItem[]
  peers: readonly PeerSummary[]
  isDeleting: boolean
  deletingId: string | null
  onDelete: (id: string) => void
  returnQuery?: string
}) {
  return (
    <div className="hidden overflow-hidden rounded-lg border bg-card shadow-xs lg:block">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Backup Config</TableHead>
            <TableHead>From → To</TableHead>
            <TableHead>Started</TableHead>
            <TableHead className="hidden text-right xl:table-cell">Duration</TableHead>
            <TableHead className="pl-4">Status</TableHead>
            <TableHead className="text-right">Size</TableHead>
            <TableHead className="hidden text-right xl:table-cell">Files</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => {
            const stats = historyStats(item)
            return (
              <TableRow key={item.id}>
                <TableCell>
                  <Link
                    href={historyDetailHref(item.id, returnQuery)}
                    className="block max-w-40 truncate font-medium text-primary hover:underline xl:max-w-44 2xl:max-w-56"
                    title={item.backupConfig?.name || undefined}
                  >
                    {item.backupConfig?.name || "Unknown"}
                  </Link>
                </TableCell>
                <TableCell>
                  {item.backupConfig ? (
                    <div
                      className="flex max-w-56 items-center gap-1.5 xl:max-w-72"
                      title={endpointsLabel(item)}
                    >
                      <span className="truncate">
                        {sourceEndpointName(item.backupConfig)}
                      </span>
                      <ArrowRightIcon
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                      <span className="truncate text-muted-foreground">
                        {destinationEndpointName(item.backupConfig)}
                      </span>
                    </div>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  <time
                    dateTime={item.startTime}
                    title={format(new Date(item.startTime), "PPpp")}
                    className="tabular-nums"
                    suppressHydrationWarning
                  >
                    {startedLabel(item.startTime)}
                  </time>
                </TableCell>
                <TableCell className="hidden text-right tabular-nums xl:table-cell">
                  {durationLabel(item)}
                </TableCell>
                <TableCell className="pl-4">{statusBadge(item, peers)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {stats.sizeBytes != null ? formatBytes(stats.sizeBytes) : "—"}
                </TableCell>
                <TableCell className="hidden text-right tabular-nums xl:table-cell">
                  {filesText(item, stats.filesLabel)}
                </TableCell>
                <TableCell className="py-1.5">
                  <HistoryEntryActions
                    item={item}
                    peers={peers}
                    isDeleting={isDeleting}
                    deletingId={deletingId}
                    onDelete={onDelete}
                    returnQuery={returnQuery}
                    className="justify-end"
                    buttonClassName="size-8"
                  />
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

export function HistoryList({
  items,
  isDeleting,
  deletingId,
  onDelete,
  returnQuery,
}: {
  items: HistoryListItem[]
  isDeleting: boolean
  deletingId: string | null
  onDelete: (id: string) => void
  /** Current list query string, preserved on the detail page's Back action. */
  returnQuery?: string
}) {
  const peersQuery = usePeers()
  const peers = peersQuery.data?.peers || []
  return (
    <>
      <HistoryCards
        items={items}
        peers={peers}
        isDeleting={isDeleting}
        deletingId={deletingId}
        onDelete={onDelete}
        returnQuery={returnQuery}
      />
      <HistoryTable
        items={items}
        peers={peers}
        isDeleting={isDeleting}
        deletingId={deletingId}
        onDelete={onDelete}
        returnQuery={returnQuery}
      />
    </>
  )
}

"use client"

import {
  DetailField,
  DetailFields,
  ResourceDetailLayout,
  ResourcePageHeader,
} from "@/components/resource-detail-layout"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import {
  DetailActionButton,
  DetailActionLink,
  DetailActions,
  DetailActionsDivider,
  detailActionDestructiveClassName,
  detailActionPrimaryClassName,
  detailActionSecondaryClassName,
} from "@/components/ui/detail-actions"
import { LoadingButton } from "@/components/ui/loading-button"
import { CancelRunButton } from "@/components/history-cancel-button"
import { QueryState } from "@/components/ui/query-state"
import { DeliveryBadge } from "@/components/peer/delivery-badge"
import { RetentionPreviewButton } from "@/components/retention-preview-dialog"
import type { ArtifactDamage } from "@/lib/backup/artifact-damage"
import { ArtifactDamageBadge } from "@/components/artifact-damage-badge"
import { DedupVerifyButton } from "@/components/dedup-verify-dialog"
import { RestoreTestButton } from "@/components/restore-test-dialog"
import { isDedupVerifyDestinationSupported } from "@/lib/dedup-verify-view"
import {
  deliveryErrorFor,
  deriveDeliveryState,
} from "@/lib/backup/delivery-state"
import { formatBandwidthLimit } from "@/lib/backup/bandwidth"
import {
  destinationEndpointName,
  destinationKindOf,
  sourceEndpointName,
  sourceKindOf,
  sourcePathLabel,
  sourceTypeLabel,
} from "@/lib/backup/endpoint-display"
import {
  formatRelativeTime,
  pickActiveRunningRun,
  type BackupRunStatus,
} from "@/lib/backup/run-status"
import {
  describeVersionRetention,
  versionRetentionPolicyFromConfig,
} from "@/lib/backup/gfs-retention"
import {
  linkedCopyParentIssue,
  linkedCopyParentIssueTitle,
} from "@/lib/backup/linked-copy"
import { formatCronExpression, formatInTimezone } from "@/lib/cron/format"
import { formatDuration } from "@/lib/format/duration"
import { useHistoryList } from "@/lib/hooks/useHistory"
import { usePeers } from "@/lib/hooks/usePeers"
import { useRestoreRuns } from "@/lib/hooks/useRestores"
import {
  RestoreStatusBadge,
  RestoreTargetText,
} from "@/components/restore-run-display"
import { useStatus } from "@/lib/hooks/useStatus"
import {
  backupDeleteDescription,
  friendNamesForPeerDestinations,
  resolveFriendName,
} from "@/lib/peer/friend-copy"
import {
  BackupNotFoundError,
  backupKeys,
  startBackup,
  useBackup,
  useBackupStorage,
  useDeleteBackup,
  useToggleBackup,
  validateBackup,
  type BackupCopySummary,
  type BackupDestinationEntry,
  type ValidateBackupResult,
} from "@/lib/hooks/useBackups"
import { flashClassName } from "@/lib/resource-actions"
import { cn, formatBytes } from "@/lib/utils"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CalendarIcon,
  CheckCircle2Icon,
  ClockIcon,
  CloudIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  HardDriveIcon,
  HistoryIcon,
  Loader2Icon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  TrashIcon,
  UsersIcon,
  XCircleIcon,
} from "lucide-react"
import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

function EndpointGlyph({ kind }: { kind: string }) {
  const className = "h-4 w-4 shrink-0"
  if (kind === "local") return <HardDriveIcon className={className} />
  if (kind === "s3") return <CloudIcon className={className} />
  if (kind === "peer") return <UsersIcon className={className} />
  if (kind === "git") return <GitBranchIcon className={className} />
  return <ServerIcon className={className} />
}

function formatMtime(value: string | null | undefined, timeZone: string) {
  if (!value) return "—"
  return formatInTimezone(new Date(value), timeZone)
}

function copyDestinationLabel(copy: BackupCopySummary): string {
  const kind = copy.destinationKind || "local"
  if (kind === "server") {
    const server = (copy as { destinationServer?: { name?: string } | null })
      .destinationServer
    return `${server?.name || "server"}:${copy.destinationPath}`
  }
  if (kind === "s3") {
    const profile = (copy as { destinationS3Profile?: { name?: string } | null })
      .destinationS3Profile
    return `${profile?.name || "S3"}:${copy.destinationPath}`
  }
  if (kind === "peer") {
    const peer = (copy as { destinationPeer?: { name?: string } | null }).destinationPeer
    return `${peer?.name || "friend"}:${copy.destinationPath}`
  }
  return `this host:${copy.destinationPath}`
}

function validationSummary(checks: { status: string }[]) {  const pass = checks.filter((c) => c.status === "pass").length
  const warn = checks.filter((c) => c.status === "warn").length
  const fail = checks.filter((c) => c.status === "fail").length
  const parts: string[] = []
  parts.push(`${pass} passed`)
  if (warn > 0) parts.push(`${warn} warning${warn === 1 ? "" : "s"}`)
  if (fail > 0) parts.push(`${fail} failed`)
  return parts.join(" · ")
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

function RunStatusBadge({ status }: { status: BackupRunStatus }) {
  const Icon =
    status === "success"
      ? CheckCircle2Icon
      : status === "failed"
        ? XCircleIcon
        : Loader2Icon

  return (
    <Badge variant={RUN_STATUS_TONE[status]} className="gap-1">
      <Icon
        className={cn("h-3 w-3", status === "running" && "animate-spin")}
        aria-hidden
      />
      {RUN_STATUS_LABEL[status]}
    </Badge>
  )
}

function EntryRows({
  entries,
  emptyLabel,
  timeZone,
}: {
  entries: BackupDestinationEntry[]
  emptyLabel: string
  timeZone: string
}) {
  if (entries.length === 0) {
    return <p className="text-sm text-muted-foreground">{emptyLabel}</p>
  }

  return (
    <ul className="divide-y rounded-md border">
      {entries.map((entry) => (
        <li
          key={`${entry.type}-${entry.name}`}
          className="flex items-start justify-between gap-3 px-3 py-2 text-sm"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-medium">
              {entry.type === "directory" ? (
                <FolderIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
              ) : (
                <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate" title={entry.name}>
                {entry.name}
              </span>
              {entry.isVersionDir ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal uppercase tracking-wide text-muted-foreground">
                  version
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {entry.type === "directory"
                ? `${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"}`
                : "File"}
              {" · "}
              {formatMtime(entry.mtime, timeZone)}
            </p>
          </div>
          <div className="shrink-0 text-right font-medium tabular-nums">{entry.size}</div>
        </li>
      ))}
    </ul>
  )
}

/** Live "Running since HH:MM (elapsed)" banner with a link to the log. */
function RunningRunBanner({
  run,
  timeZone,
}: {
  run: { id: string; startTime: string }
  timeZone: string
}) {
  const [now, setNow] = useState(0)

  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [run.id])

  const started = new Date(run.startTime)
  const elapsed = now ? formatDuration(now - started.getTime()) : null

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sm text-sky-900 dark:text-sky-200"
    >
      <Loader2Icon className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
      <span className="min-w-0 flex-1">
        Running since {formatInTimezone(started, timeZone, { timeStyle: "short" })}
        {elapsed ? ` (${elapsed})` : null}
      </span>
      <Link
        href={`/history/${run.id}`}
        className="shrink-0 font-medium underline underline-offset-2 hover:no-underline"
      >
        View log
      </Link>
      <CancelRunButton historyId={run.id} />
    </div>
  )
}

type RunningHistoryRow = {
  id: string
  status: string
  startTime: string
}

export default function BackupDetailPage() {
  const router = useRouter()
  const params = useParams()
  const backupId = params.id as string
  const queryClient = useQueryClient()

  const query = useBackup(backupId)
  const storageQuery = useBackupStorage(backupId)
  const [storageRefreshing, setStorageRefreshing] = useState(false)
  const refreshStorage = async () => {
    setStorageRefreshing(true)
    try {
      await storageQuery.refresh()
    } catch {
      await storageQuery.refetch()
    } finally {
      setStorageRefreshing(false)
    }
  }
  const runningQuery = useHistoryList(
    { configId: backupId, status: "running" },
    { limit: 5, offset: 0 }
  )
  const peersQuery = usePeers()
  const statusQuery = useStatus()
  const latestHistoryQuery = useHistoryList(
    { configId: backupId },
    { limit: 1, offset: 0 }
  )
  const lastRestoreQuery = useRestoreRuns({ configId: backupId, limit: 1 })
  const lastRestore = lastRestoreQuery.data?.restores?.[0]
  const latestRun = latestHistoryQuery.data?.history?.[0] as
    | {
        id: string
        startTime: string
        status?: string | null
        artifactPath?: string | null
        artifactRemoved?: boolean | null
        artifactDamage?: ArtifactDamage | null
        errorSnippet?: string | null
        mailboxPending?: boolean | null
        deliveryState?: string | null
        deliveryError?: string | null
        mailboxError?: string | null
        backupConfig?: {
          destinationKind?: string | null
          destinationPeerId?: string | null
          destinationPeer?: { id?: string | null } | null
        } | null
      }
    | undefined
  const peers = peersQuery.data?.peers || []
  const friendPeerId = query.data?.destinationPeerId || null
  const friendName = resolveFriendName(peers, friendPeerId)
  const latestDeliveryState = latestRun
    ? deriveDeliveryState({
        status: latestRun.status,
        deliveryState: latestRun.deliveryState,
        mailboxPending: latestRun.mailboxPending,
        deliveryError: latestRun.deliveryError,
        mailboxError: latestRun.mailboxError,
        artifactPath: latestRun.artifactPath,
        artifactRemoved: latestRun.artifactRemoved,
        destinationKind: latestRun.backupConfig?.destinationKind,
      })
    : null
  const latestDeliveryError = latestRun
    ? deliveryErrorFor({
        deliveryError: latestRun.deliveryError,
        mailboxError: latestRun.mailboxError,
      })
    : null
  const deleteBackup = useDeleteBackup()
  const toggleBackup = useToggleBackup()

  const [validateResult, setValidateResult] = useState<ValidateBackupResult | null>(null)
  const [checksToggle, setChecksToggle] = useState<boolean | null>(null)
  const [runFlash, setRunFlash] = useState<"success" | "failed" | null>(null)

  const backup = query.data
  const timezone = backup?.timezone || "UTC"
  const isLinkedCopy = Boolean(backup?.copyOfConfigId)
  const isInstanceBackup = backup?.sourceType === "lazybackup_instance"
  const linkedCopyParentName = backup?.parent?.name || backup?.parentName || "parent backup"
  const linkedCopies = backup?.copies ?? []
  // Same parent rules as the API: Bro Space destinations and password-only
  // destination servers cannot be copy parents today.
  const addCopyIssue = backup
    ? linkedCopyParentIssue({
        id: backup.id,
        name: backup.name,
        copyOfConfigId: backup.copyOfConfigId ?? null,
        sourceType: backup.sourceType ?? null,
        destinationKind: backup.destinationKind ?? null,
        destinationServerId: backup.destinationServerId ?? null,
        destinationS3ProfileId: backup.destinationS3ProfileId ?? null,
        destinationPeerId: backup.destinationPeerId ?? null,
        destinationPath: backup.destinationPath,
        destinationServerAuthType: backup.destinationServer?.authType ?? null,
      })
    : null
  const deleteFriendNames = backup
    ? friendNamesForPeerDestinations(peers, [backup, ...linkedCopies])
    : []

  const runningRows = (runningQuery.data?.history ?? []) as RunningHistoryRow[]
  const runningRun = pickActiveRunningRun(runningRows)
  const isRunning = Boolean(runningRun)
  const queuedRun =
    statusQuery.data?.queuedRuns?.find((item) => item.configId === backupId) ?? null

  const displayedValidation: ValidateBackupResult | null =
    validateResult ??
    (backup?.lastValidation
      ? {
          ok: backup.lastValidation.ok,
          checks: backup.lastValidation.checks,
          at: backup.lastValidation.at,
        }
      : null)

  // Failed validations start expanded so the reason is visible on revisit.
  const checksExpanded =
    checksToggle ?? Boolean(displayedValidation && !displayedValidation.ok)

  useEffect(() => {
    if (!runFlash) return
    const timer = window.setTimeout(() => setRunFlash(null), 1400)
    return () => window.clearTimeout(timer)
  }, [runFlash])

  // When the running row disappears (finished), refresh last-run state even if
  // the SSE connection is unavailable.
  const sawRunningRun = useRef(false)
  useEffect(() => {
    if (runningRun) {
      sawRunningRun.current = true
      return
    }
    if (sawRunningRun.current && !runningQuery.isFetching) {
      sawRunningRun.current = false
      void queryClient.invalidateQueries({
        queryKey: backupKeys.detail(backupId),
        exact: true,
      })
      void queryClient.invalidateQueries({ queryKey: backupKeys.lists() })
    }
  }, [runningRun, runningQuery.isFetching, queryClient, backupId])

  // Start the run and let the history row + SSE events drive progress.
  const startRunMutation = useMutation({
    mutationFn: () => startBackup(backupId),
    onSuccess: (outcome) => {
      setRunFlash("success")
      if (outcome.attached) {
        toast.info("A run is already in progress — following it")
      }
      void queryClient.invalidateQueries({ queryKey: ["history"] })
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
      void queryClient.invalidateQueries({ queryKey: backupKeys.lists() })
      void queryClient.invalidateQueries({
        queryKey: backupKeys.detail(backupId),
        exact: true,
      })
    },
    onError: (error) => {
      console.error("Error running backup:", error)
      setRunFlash("failed")
      toast.error(error instanceof Error ? error.message : "Failed to run backup")
    },
  })

  const validateMutation = useMutation({
    mutationFn: () => validateBackup(backupId),
    onSuccess: (result) => {
      setValidateResult(result)
      setChecksToggle(!result.ok)
      // exact: don't re-walk /storage just because validation ran.
      void queryClient.invalidateQueries({
        queryKey: backupKeys.detail(backupId),
        exact: true,
      })
      void queryClient.invalidateQueries({ queryKey: backupKeys.lists() })
      if (result.ok) {
        const warns = result.checks.filter((c) => c.status === "warn")
        if (warns.length > 0) {
          toast.success(
            `Validation passed with ${warns.length} warning${
              warns.length === 1 ? "" : "s"
            }`
          )
        } else {
          toast.success("Validation passed — ready to run")
        }
      } else {
        const firstFail = result.checks.find((c) => c.status === "fail")
        toast.error(firstFail?.message || "Validation failed")
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to validate backup")
    },
  })

  const scheduleLabel = backup
    ? backup.scheduleLabel || formatCronExpression(backup.schedule)
    : ""

  const storage = storageQuery.data
  const listingEntries =
    storage?.versioning.enabled && storage.versioning.versionCount > 0
      ? storage.versioning.versions
      : storage?.topLevel ?? []

  const notFound = query.error instanceof BackupNotFoundError

  return (
    <div className="space-y-6">
      <ResourcePageHeader
        backHref="/backups"
        backLabel="Back to backups"
        title={backup?.name ?? "Backup"}
      />

      {notFound ? (
        <div className="rounded-lg border border-dashed py-16 text-center">
          <FolderIcon className="mx-auto mb-3 h-12 w-12 text-muted-foreground" />
          <h2 className="text-lg font-semibold">Backup not found</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            It may have been deleted, or this link is out of date.
          </p>
          <Button asChild className="mt-4">
            <Link href="/backups">
              <ArrowLeftIcon className="mr-2 h-4 w-4" />
              Back to backups
            </Link>
          </Button>
        </div>
      ) : (
        <QueryState
          query={query}
          dataLabel="backup configuration"
          errorIcon={<FolderIcon className="h-12 w-12 text-red-500" />}
          emptyIcon={<FolderIcon className="h-12 w-12 text-muted-foreground" />}
          emptyMessage="Backup configuration not found"
          isDataEmpty={(data) => !data}
        >
          {backup ? (
            <>
              {runningRun ? (
                <RunningRunBanner run={runningRun} timeZone={timezone} />
              ) : null}
              <ResourceDetailLayout
                backHref="/backups"
                backLabel="Back to backups"
                title={backup.name}
                hideHeader
                detailsTitle="Backup Details"
                details={
                  <DetailFields>
                    <DetailField label="From" className="text-base">
                      <div className="flex items-start gap-2">
                        {isLinkedCopy ? (
                          <CopyIcon className="mt-0.5 h-4 w-4 shrink-0" />
                        ) : (
                          <EndpointGlyph kind={sourceKindOf(backup)} />
                        )}
                        <span className="min-w-0 break-all">
                          {isLinkedCopy ? (
                            <>
                              Copy of{" "}
                              <Link
                                href={`/backups/${backup.copyOfConfigId}`}
                                className="underline underline-offset-2 hover:no-underline"
                              >
                                {linkedCopyParentName}
                              </Link>
                              <span className="text-muted-foreground">
                                {" "}
                                · the parent&apos;s output
                              </span>
                            </>
                          ) : (
                            <>
                              {sourceEndpointName(backup)}
                              <span className="text-muted-foreground"> · </span>
                              {sourcePathLabel(backup)}
                            </>
                          )}
                        </span>
                      </div>
                    </DetailField>
                    <DetailField label="To" className="text-base">
                      <div className="flex items-start gap-2">
                        <EndpointGlyph kind={destinationKindOf(backup)} />
                        <span className="min-w-0 break-all">
                          {destinationEndpointName(backup)}
                          <span className="text-muted-foreground"> · </span>
                          {backup.destinationPath}
                        </span>
                      </div>
                    </DetailField>
                    <DetailField label="Source Type">
                      {isLinkedCopy ? "Linked copy" : sourceTypeLabel(backup)}
                    </DetailField>
                    <DetailField label="Schedule">
                      {isLinkedCopy ? (
                        <span className="flex items-center gap-2">
                          <CalendarIcon className="h-4 w-4 shrink-0" />
                          <span className="min-w-0 break-words">
                            Runs after {linkedCopyParentName}
                          </span>
                        </span>
                      ) : (
                        <span className="flex items-center gap-2">
                          <CalendarIcon className="h-4 w-4 shrink-0" />
                          <span className="min-w-0 break-words">
                            {scheduleLabel} ({backup.schedule})
                          </span>
                        </span>
                      )}
                    </DetailField>
                    <DetailField label="Next run">
                      {isLinkedCopy ? (
                        <span className="text-muted-foreground">
                          {backup.enabled
                            ? `After each successful run of ${linkedCopyParentName}`
                            : "Paused"}
                        </span>
                      ) : backup.enabled ? (
                        <span className="flex flex-wrap items-center gap-2">
                          <ClockIcon className="h-4 w-4 shrink-0" />
                          <span>
                            {backup.nextRunFormatted || "—"}
                            {backup.timezone ? (
                              <span className="ml-2 text-sm text-muted-foreground">
                                ({backup.timezone})
                              </span>
                            ) : null}
                          </span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">Paused</span>
                      )}
                    </DetailField>
                    <DetailField label="Last run">
                      {latestRun ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <RunStatusBadge
                            status={(latestRun.status ||
                              "failed") as BackupRunStatus}
                          />
                          {latestRun.artifactDamage ? (
                            <ArtifactDamageBadge
                              damage={latestRun.artifactDamage}
                            />
                          ) : null}
                          <span
                            className="text-sm text-muted-foreground"
                            title={latestRun.startTime}
                          >
                            {formatRelativeTime(latestRun.startTime)}
                          </span>
                          <Link
                            href={`/history/${latestRun.id}`}
                            className="text-sm underline underline-offset-2 hover:no-underline"
                          >
                            View log
                          </Link>
                          {latestRun.status === "failed" &&
                          latestRun.errorSnippet ? (
                            <p className="w-full break-words text-xs text-destructive">
                              {latestRun.errorSnippet}
                            </p>
                          ) : null}
                        </div>
                      ) : backup.latestRun ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <RunStatusBadge status={backup.latestRun.status} />
                          <span
                            className="text-sm text-muted-foreground"
                            title={backup.latestRun.startTime}
                          >
                            {formatRelativeTime(backup.latestRun.startTime)}
                          </span>
                          <Link
                            href={`/history/${backup.latestRun.id}`}
                            className="text-sm underline underline-offset-2 hover:no-underline"
                          >
                            View log
                          </Link>
                          {backup.latestRun.status === "failed" &&
                          backup.latestRun.errorSnippet ? (
                            <p className="w-full break-words text-xs text-destructive">
                              {backup.latestRun.errorSnippet}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-muted-foreground">Never run</span>
                      )}
                    </DetailField>
                    <DetailField label="Last restore">
                      {lastRestore ? (
                        <span className="flex flex-wrap items-center gap-2">
                          <RestoreStatusBadge status={lastRestore.status} />
                          <span
                            className="text-sm text-muted-foreground"
                            title={lastRestore.startTime}
                          >
                            {formatRelativeTime(lastRestore.startTime)}
                          </span>
                          <span className="text-sm" aria-hidden>
                            →
                          </span>
                          <span className="text-sm">
                            <RestoreTargetText target={lastRestore.target} />
                          </span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">Never restored</span>
                      )}
                    </DetailField>
                    <DetailField label="Status">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={backup.enabled ? "success" : "muted"}>
                          {backup.enabled ? "Active" : "Paused"}
                        </Badge>
                        {queuedRun ? (
                          <Badge
                            variant="info"
                            className="gap-1"
                            title={`Waiting for a free run slot — ${queuedRun.reason} queued at ${queuedRun.queuedAt}`}
                          >
                            <ClockIcon className="h-3 w-3" aria-hidden />
                            Queued
                          </Badge>
                        ) : null}
                        <LoadingButton
                          onClick={() => toggleBackup.mutate(backup.id)}
                          isLoading={toggleBackup.isPending}
                          loadingText={backup.enabled ? "Pausing…" : "Resuming…"}
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                        >
                          {backup.enabled ? (
                            <PauseIcon className="mr-1 h-3.5 w-3.5" />
                          ) : (
                            <PlayIcon className="mr-1 h-3.5 w-3.5" />
                          )}
                          {backup.enabled ? "Pause" : "Resume"}
                        </LoadingButton>
                      </div>
                    </DetailField>
                    <DetailField label="Encryption">
                      {destinationKindOf(backup) === "peer"
                        ? "Encrypted (forced for Bro Space)"
                        : backup.enableEncryption
                          ? "Encrypted (age)"
                          : "Not encrypted"}
                    </DetailField>
                    <DetailField label="Storage">
                      {backup.enableDedup ? "Deduplicated (chunks)" : "Standard"}
                    </DetailField>
                    <DetailField label="File retention">
                      {backup.enableFileRetention
                        ? `${backup.retentionMaxAge ?? 30} ${
                            backup.retentionMaxAgeUnit === "months"
                              ? "months"
                              : "days"
                          }, keep at least ${backup.retentionMinKeep ?? 5}`
                        : "Off"}
                    </DetailField>
                    <DetailField label="Versioning">
                      {backup.enableVersioning
                        ? `Enabled (${describeVersionRetention(
                            versionRetentionPolicyFromConfig(backup)
                          )})`
                        : "Disabled"}
                    </DetailField>
                    <DetailField label="Retention preview">
                      <div className="space-y-1">
                        <RetentionPreviewButton backupId={backup.id} />
                        <p className="text-xs text-muted-foreground">
                          Shows which versions or archives the next successful run would
                          delete. Reads only.
                        </p>
                      </div>
                    </DetailField>
                    <DetailField label="Bandwidth limit">
                      {formatBandwidthLimit(backup.bandwidthLimitKbps)}
                    </DetailField>
                    <DetailField label="Restore test">
                      <span className="text-sm">
                        {backup.restoreTestIntervalDays &&
                        backup.restoreTestIntervalDays > 0
                          ? `Every ${backup.restoreTestIntervalDays} day${backup.restoreTestIntervalDays === 1 ? "" : "s"}`
                          : "Off"}
                        {backup.restoreTestImage ? ` · image ${backup.restoreTestImage}` : ""}
                      </span>
                    </DetailField>
                    {backup && destinationKindOf(backup) === "peer" ? (
                      <DetailField label="Last delivery">
                        {latestRun ? (
                          latestDeliveryState ? (
                            <div className="space-y-1">
                              <DeliveryBadge
                                state={latestDeliveryState}
                                friendName={friendName}
                                error={latestDeliveryError}
                              />
                              <p className="text-xs text-muted-foreground">
                                {latestDeliveryState === "waiting"
                                  ? `Saved here — waiting for ${friendName}'s app to store it.`
                                  : latestDeliveryState === "failed"
                                    ? latestDeliveryError ||
                                      `The last run did not reach ${friendName}'s disk.`
                                    : `Stored off-site on ${friendName}'s computer.`}
                              </p>
                            </div>
                          ) : (
                            <span className="text-sm text-muted-foreground">
                              Last run {latestRun.status} — no off-site copy recorded.
                            </span>
                          )
                        ) : (
                          <span className="text-sm text-muted-foreground">No runs yet</span>
                        )}
                      </DetailField>
                    ) : null}
                    {backup.deleteExtraneous ? (
                      <DetailField label="Mirror deletes">
                        On — destination files missing at source are removed (rsync --delete)
                      </DetailField>
                    ) : null}
                    {backup.excludePatterns && (
                      <div className="min-w-0">
                        <dt className="text-sm font-medium text-muted-foreground">
                          Exclude Patterns
                        </dt>
                        <dd className="mt-1 whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-sm">
                          {backup.excludePatterns}
                        </dd>
                      </div>
                    )}
                    {backup.preBackupCommands && (
                      <div className="min-w-0">
                        <dt className="text-sm font-medium text-muted-foreground">
                          Pre-Backup Commands
                        </dt>
                        <dd className="mt-1 whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-sm">
                          {backup.preBackupCommands}
                        </dd>
                      </div>
                    )}
                    {backup.postBackupCommands && (
                      <div className="min-w-0">
                        <dt className="text-sm font-medium text-muted-foreground">
                          Post-Backup Commands
                        </dt>
                        <dd className="mt-1 whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-sm">
                          {backup.postBackupCommands}
                        </dd>
                      </div>
                    )}
                    {backup.onFailureCommands && (
                      <div className="min-w-0">
                        <dt className="text-sm font-medium text-muted-foreground">
                          On-Failure Commands
                        </dt>
                        <dd className="mt-1 whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-sm">
                          {backup.onFailureCommands}
                        </dd>
                      </div>
                    )}
                  </DetailFields>
                }
              actions={
                <DetailActions>
                  <LoadingButton
                    onClick={() => startRunMutation.mutate()}
                    isLoading={startRunMutation.isPending}
                    loadingText="Starting…"
                    disabled={isRunning}
                    className={cn(
                      detailActionPrimaryClassName,
                      flashClassName(runFlash)
                    )}
                  >
                    {isRunning ? (
                      <Loader2Icon className="animate-spin" />
                    ) : (
                      <PlayIcon />
                    )}
                    {isRunning ? "Running…" : "Run now"}
                  </LoadingButton>

                  <LoadingButton
                    onClick={() => validateMutation.mutate()}
                    isLoading={validateMutation.isPending}
                    loadingText="Validating…"
                    variant="secondary"
                    className={detailActionSecondaryClassName}
                  >
                    <ShieldCheckIcon />
                    Validate
                  </LoadingButton>

                  {(backup.enableDedup || storage?.dedup) &&
                  isDedupVerifyDestinationSupported(backup.destinationKind) ? (
                    <DedupVerifyButton
                      backupId={backup.id}
                      destinationKind={backup.destinationKind}
                    />
                  ) : null}

                  {backup.sourceType !== "lazybackup_instance" ? (
                    <RestoreTestButton
                      backupId={backup.id}
                      intervalDays={backup.restoreTestIntervalDays ?? null}
                      image={backup.restoreTestImage ?? null}
                    />
                  ) : null}

                  <DetailActionLink href={`/backups/${backup.id}/edit`}>
                    <PencilIcon />
                    Edit
                  </DetailActionLink>

                  {isLinkedCopy ? null : (
                    <>
                      {isInstanceBackup ? null : addCopyIssue ? (
                        <DetailActionButton
                          type="button"
                          disabled
                          title={`${linkedCopyParentIssueTitle(addCopyIssue)}: ${addCopyIssue.message}`}
                          className="cursor-not-allowed opacity-60"
                        >
                          <CopyIcon />
                          Add copy
                        </DetailActionButton>
                      ) : (
                        <DetailActionLink href={`/backups/new?copyOf=${backup.id}`}>
                          <CopyIcon />
                          Add copy
                        </DetailActionLink>
                      )}
                      <DetailActionLink href={`/backups/new?cloneFrom=${backup.id}`}>
                        <CopyIcon />
                        Clone
                      </DetailActionLink>
                    </>
                  )}

                  <DetailActionLink href={`/history?configId=${backup.id}`}>
                    <HistoryIcon />
                    View history
                  </DetailActionLink>

                  {backup.serverId && (
                    <DetailActionLink href={`/servers/${backup.serverId}`}>
                      <ServerIcon />
                      Source server
                    </DetailActionLink>
                  )}
                  {backup.destinationServerId && (
                    <DetailActionLink href={`/servers/${backup.destinationServerId}`}>
                      <ServerIcon />
                      Destination server
                    </DetailActionLink>
                  )}
                  {backup.sourceS3ProfileId && (
                    <DetailActionLink href={`/s3-profiles/${backup.sourceS3ProfileId}`}>
                      <CloudIcon />
                      Source S3
                    </DetailActionLink>
                  )}
                  {backup.destinationS3ProfileId && (
                    <DetailActionLink
                      href={`/s3-profiles/${backup.destinationS3ProfileId}`}
                    >
                      <CloudIcon />
                      Destination S3
                    </DetailActionLink>
                  )}
                  {backup.sourceGitRepoId && (
                    <DetailActionLink href={`/git-repos/${backup.sourceGitRepoId}`}>
                      <GitBranchIcon />
                      Source Git
                    </DetailActionLink>
                  )}

                  <DetailActionsDivider />

                  <DeleteConfirmationDialog
                    title="Delete this backup?"
                    description={backupDeleteDescription({
                      linkedCopyNames: linkedCopies.map((copy) => copy.name),
                      friendNames: deleteFriendNames,
                    })}
                    onConfirm={async () => {
                      await deleteBackup.mutateAsync(backup.id)
                      router.push("/backups")
                    }}
                    isPending={deleteBackup.isPending}
                    buttonText="Delete"
                    triggerButtonClassName={detailActionDestructiveClassName}
                  >
                    <button
                      type="button"
                      disabled={isRunning || startRunMutation.isPending}
                      title={
                        isRunning
                          ? "Cannot delete while a backup is running"
                          : undefined
                      }
                      className={cn(
                        detailActionDestructiveClassName,
                        "disabled:pointer-events-none disabled:opacity-50"
                      )}
                    >
                      <TrashIcon />
                      Delete
                    </button>
                  </DeleteConfirmationDialog>
                </DetailActions>
              }
              actionsExtra={
                displayedValidation ? (
                  <div className="mt-3 space-y-2 border-t pt-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">
                          Validation{" "}
                          {displayedValidation.ok ? (
                            <span className="text-green-600 dark:text-green-400">
                              passed
                            </span>
                          ) : (
                            <span className="text-destructive">failed</span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {displayedValidation.at
                            ? formatInTimezone(
                                new Date(displayedValidation.at),
                                timezone
                              )
                            : "Just now"}
                          {" · "}
                          {validationSummary(displayedValidation.checks)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setChecksToggle(!checksExpanded)}
                        aria-expanded={checksExpanded}
                        aria-controls="validation-checks"
                        className="shrink-0 cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:underline"
                      >
                        {checksExpanded ? "Hide" : "Details"}
                      </button>
                    </div>
                    <ul
                      id="validation-checks"
                      hidden={!checksExpanded}
                      className="space-y-1.5 text-sm"
                    >
                      {displayedValidation.checks.map((check) => (
                        <li
                          key={check.id}
                          className="flex gap-2 rounded-md border bg-muted/30 px-2.5 py-1.5"
                        >
                          {check.status === "pass" ? (
                            <CheckCircle2Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-green-600 dark:text-green-400" />
                          ) : check.status === "warn" ? (
                            <AlertTriangleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                          ) : (
                            <XCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                          )}
                          <div className="min-w-0">
                            <div className="text-sm font-medium leading-tight">
                              {check.label}
                            </div>
                            <p className="break-words text-xs text-muted-foreground">
                              {check.message}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="mt-3 border-t pt-3 text-xs text-muted-foreground">
                    Not validated yet — run Validate to probe endpoints without
                    transferring data.
                  </p>
                )
              }
            >
              {!isLinkedCopy && !isInstanceBackup && (
                <div className="rounded-lg border bg-card p-6 text-card-foreground shadow">
                  <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="flex items-center gap-2 text-xl font-semibold">
                        <CopyIcon className="h-5 w-5" />
                        Linked copies
                      </h2>
                      <p className="mt-1 text-sm text-muted-foreground">
                        A copy re-lands this backup&apos;s latest successful output to a
                        second destination after every run (3-2-1). A failing copy never
                        affects this backup.
                      </p>
                    </div>
                    {addCopyIssue ? (
                      <button
                        type="button"
                        disabled
                        title={`${linkedCopyParentIssueTitle(addCopyIssue)}: ${addCopyIssue.message}`}
                        className="inline-flex h-9 cursor-not-allowed items-center justify-center rounded-md border px-3 text-sm font-medium text-muted-foreground opacity-60"
                      >
                        <PlusIcon className="mr-1.5 h-4 w-4" />
                        Add copy
                      </button>
                    ) : (
                      <Link
                        href={`/backups/new?copyOf=${backup.id}`}
                        className="inline-flex h-9 items-center justify-center rounded-md border px-3 text-sm font-medium transition-colors hover:bg-accent"
                      >
                        <PlusIcon className="mr-1.5 h-4 w-4" />
                        Add copy
                      </Link>
                    )}
                  </div>
                  {addCopyIssue && (
                    <p className="mb-3 text-xs text-muted-foreground">
                      {linkedCopyParentIssueTitle(addCopyIssue)}. {addCopyIssue.message}
                    </p>
                  )}
                  {linkedCopies.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {addCopyIssue
                        ? "No copies yet."
                        : "No copies yet. Add one to keep a second copy on another disk, server, S3 or a friend's computer."}
                    </p>
                  ) : (
                    <ul className="divide-y rounded-md border">
                      {linkedCopies.map((copy) => (
                        <li
                          key={copy.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2 font-medium">
                              <Link
                                href={`/backups/${copy.id}`}
                                className="underline underline-offset-2 hover:no-underline"
                              >
                                {copy.name}
                              </Link>
                              <Badge variant={copy.enabled ? "success" : "muted"}>
                                {copy.enabled ? "Active" : "Paused"}
                              </Badge>
                            </div>
                            <p className="mt-0.5 break-all text-xs text-muted-foreground">
                              {copyDestinationLabel(copy)}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {copy.latestRun ? (
                              <>
                                <RunStatusBadge status={copy.latestRun.status} />
                                <span className="text-xs text-muted-foreground">
                                  {formatRelativeTime(copy.latestRun.startTime)}
                                </span>
                              </>
                            ) : (
                              <Badge variant="muted">Never run</Badge>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              <div className="rounded-lg border bg-card p-6 text-card-foreground shadow">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="flex items-center gap-2 text-xl font-semibold">
                      <HardDriveIcon className="h-5 w-5" />
                      {destinationKindOf(backup) === "local"
                        ? "On-disk backups"
                        : "Destination storage"}
                    </h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {destinationKindOf(backup) === "server"
                        ? "Destination is on a remote server — totals come from the run history, not a disk walk."
                        : destinationKindOf(backup) === "s3"
                          ? "Destination is an S3 prefix — totals come from the run history, not an object listing."
                          : destinationKindOf(backup) === "peer"
                            ? `Destination is on ${friendName}'s computer — totals come from the run history.`
                            : "Summary of files stored at this destination on the LazyBackup host."}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshStorage()}
                    disabled={storageQuery.isFetching || storageRefreshing}
                    className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    <RefreshCwIcon
                      className={`h-4 w-4 ${
                        storageQuery.isFetching || storageRefreshing ? "animate-spin" : ""
                      }`}
                    />
                    Refresh
                  </button>
                </div>

                <QueryState
                  query={storageQuery}
                  dataLabel="on-disk backups"
                  errorIcon={<HardDriveIcon className="h-12 w-12 text-red-500" />}
                  emptyIcon={
                    <HardDriveIcon className="h-12 w-12 text-muted-foreground" />
                  }
                  emptyMessage="No storage summary available"
                  isDataEmpty={(data) => !data}
                >
                  {storage && (
                    <div className="space-y-5">
                      {!storage.exists ? (
                        <p className="text-sm text-muted-foreground">
                          Destination path not found yet. It is created when the
                          first backup runs.
                        </p>
                      ) : (
                        <>
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="text-3xl font-bold">
                                {storage.totalSize}
                              </div>
                              {storage.source === "history" ? (
                                <Badge variant="muted">Estimated from history</Badge>
                              ) : null}
                            </div>
                            <div className="text-sm text-muted-foreground">
                              {storage.source === "history"
                                ? "Total from run history"
                                : "Total on disk"}
                              {storage.estimated
                                ? " · some sizes fall back to logical run totals"
                                : ""}
                            </div>
                            <p
                              className="mt-1 break-all font-mono text-xs text-muted-foreground"
                              title={storage.path}
                            >
                              {storage.path}
                            </p>
                            {storage.remote && storage.remoteServerName ? (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {storage.remoteServerName}
                              </p>
                            ) : null}
                            {storage.warning ? (
                              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                                {storage.warning}
                              </p>
                            ) : null}
                          </div>

                          {storage.dedup ? (
                            <div className="rounded-md bg-muted/40 p-3 text-sm">
                              <span className="text-muted-foreground">
                                Deduplicated:{" "}
                              </span>
                              <span className="font-medium">
                                {storage.dedup.uniqueBytes != null
                                  ? formatBytes(storage.dedup.uniqueBytes)
                                  : "unknown"}{" "}
                                unique / {formatBytes(storage.dedup.logicalBytes)}{" "}
                                logical
                                {storage.dedup.ratio != null
                                  ? ` (${storage.dedup.ratio.toFixed(1)}×)`
                                  : ""}
                              </span>
                              {storage.dedup.packCount != null ? (
                                <span className="text-muted-foreground">
                                  {" "}
                                  · {storage.dedup.packCount} pack
                                  {storage.dedup.packCount === 1 ? "" : "s"}
                                </span>
                              ) : null}
                            </div>
                          ) : null}

                          <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                              <div className="rounded-md bg-muted/40 p-3">
                                <dt className="text-muted-foreground">Files</dt>
                                <dd className="text-lg font-semibold">
                                  {storage.fileCount}
                                </dd>
                              </div>
                              <div className="rounded-md bg-muted/40 p-3">
                                <dt className="text-muted-foreground">Folders</dt>
                                <dd className="text-lg font-semibold">
                                  {storage.directoryCount}
                                </dd>
                              </div>
                              <div className="rounded-md bg-muted/40 p-3">
                                <dt className="text-muted-foreground">
                                  Versioning
                                </dt>
                                <dd className="text-lg font-semibold">
                                  {storage.versioning.enabled
                                    ? backup.versionRetentionMode === "gfs"
                                      ? `${storage.versioning.versionCount} (smart)`
                                      : `${storage.versioning.versionCount}/${
                                          storage.versioning.versionsToKeep ?? "—"
                                        }`
                                    : "Off"}
                                </dd>
                              </div>
                              <div className="rounded-md bg-muted/40 p-3">
                                <dt className="text-muted-foreground">
                                  Last modified
                                </dt>
                                <dd className="text-sm font-semibold leading-6">
                                  {formatMtime(storage.lastModified, timezone)}
                                </dd>
                              </div>
                            </dl>

                            <div>
                              <h3 className="mb-2 text-sm font-medium">
                                {storage.versioning.enabled &&
                                storage.versioning.versionCount > 0
                                  ? "Versions"
                                  : "Top-level entries"}
                              </h3>
                              <EntryRows
                                entries={listingEntries}
                                emptyLabel="Destination exists but has no readable files yet."
                                timeZone={timezone}
                              />
                              {storage.truncated ? (
                                <p className="mt-2 text-xs text-muted-foreground">
                                  Showing the newest entries only.
                                </p>
                              ) : null}
                            </div>
                          </>
                      )}
                    </div>
                  )}
                </QueryState>
              </div>
            </ResourceDetailLayout>
            </>
          ) : null}
        </QueryState>
      )}
    </div>
  )
}

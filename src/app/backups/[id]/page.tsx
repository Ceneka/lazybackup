"use client"

import {
  DetailField,
  DetailFields,
  ResourceDetailLayout,
  ResourcePageHeader,
} from "@/components/resource-detail-layout"
import { Alert } from "@/components/ui/alert"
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
import { HistoryFilesDialog } from "@/components/history-files-dialog"
import { QueryState } from "@/components/ui/query-state"
import { DeliveryBadge } from "@/components/peer/delivery-badge"
import { RestrictedShellHelp } from "@/components/restricted-shell-help"
import { RetentionPreviewButton } from "@/components/retention-preview-dialog"
import type { ArtifactDamage } from "@/lib/backup/artifact-damage"
import { ArtifactDamageBadge } from "@/components/artifact-damage-badge"
import { DedupVerifyButton } from "@/components/dedup-verify-dialog"
import { RestoreTestButton } from "@/components/restore-test-dialog"
import { StoredRunsButton } from "@/components/stored-runs-dialog"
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
import {
  sourceSupportsCommands,
  sourceSupportsExcludePatterns,
} from "@/lib/backup/source-support"
import { formatCronExpression, formatInTimezone } from "@/lib/cron/format"
import { formatDuration } from "@/lib/format/duration"
import { useHistoryList, useLatestAvailableRun } from "@/lib/hooks/useHistory"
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
  CheckCircle2Icon,
  ClockIcon,
  CloudIcon,
  CopyIcon,
  DownloadIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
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
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"

function EndpointGlyph({ kind }: { kind: string }) {
  const className = "mt-0.5 size-4 shrink-0 text-muted-foreground"
  if (kind === "local") return <HardDriveIcon className={className} />
  if (kind === "s3") return <CloudIcon className={className} />
  if (kind === "peer") return <UsersIcon className={className} />
  if (kind === "git") return <GitBranchIcon className={className} />
  return <ServerIcon className={className} />
}

/** Long paths wrap after a "/" before they break inside a segment. */
function PathText({ path }: { path: string }) {
  return (
    <span className="[overflow-wrap:anywhere]">
      {(path.match(/[^/]*\/|[^/]+/g) ?? []).map((part, index) => (
        <Fragment key={index}>
          {part}
          <wbr />
        </Fragment>
      ))}
    </span>
  )
}

/** Endpoint name with its path (or volume, database…) on the line below. */
function EndpointValue({
  icon,
  name,
  detail,
}: {
  icon: ReactNode
  name: ReactNode
  detail: ReactNode
}) {
  return (
    <div className="flex items-start gap-2">
      {icon}
      <div className="min-w-0">
        <div className="font-medium">{name}</div>
        <div className="text-muted-foreground">{detail}</div>
      </div>
    </div>
  )
}

/** Patterns are stored one per line; older rows hold a JSON array. */
function excludePatternList(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean)
  } catch {
    // Not JSON: one pattern per line.
  }
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

function CommandsField({ label, value }: { label: string; value: string }) {
  return (
    <DetailField label={label} wide>
      <pre className="mt-1 whitespace-pre-wrap rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
        {value}
      </pre>
    </DetailField>
  )
}

/** Card below the details: title + action on one row, description under them. */
function SectionCard({
  title,
  description,
  action,
  children,
}: {
  title: string
  description: ReactNode
  action: ReactNode
  children: ReactNode
}) {
  return (
    <section className="rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5">
      <div className="mb-4 space-y-1">
        <div className="flex items-center justify-between gap-3">
          <h2 className="min-w-0 text-base font-semibold">{title}</h2>
          {action}
        </div>
        <p className="max-w-prose text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  )
}

function StorageStat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md bg-muted/50 px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-balance text-sm font-semibold tabular-nums">{value}</dd>
    </div>
  )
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

function validationSummary(checks: { status: string }[]) {
  const pass = checks.filter((c) => c.status === "pass").length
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
  showVersionTag,
}: {
  entries: BackupDestinationEntry[]
  emptyLabel: string
  timeZone: string
  /** Mark version folders; pointless when the whole list is versions. */
  showVersionTag: boolean
}) {
  if (entries.length === 0) {
    return <p className="text-sm text-muted-foreground">{emptyLabel}</p>
  }

  return (
    <ul className="divide-y rounded-md border">
      {entries.map((entry) => (
        <li
          key={`${entry.type}-${entry.name}`}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-sm"
        >
          <div className="col-span-2 flex min-w-0 items-start gap-2 font-medium sm:col-span-1">
            {entry.type === "directory" ? (
              <FolderIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            ) : (
              <FileIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 [overflow-wrap:anywhere]">{entry.name}</span>
            {showVersionTag && entry.isVersionDir ? (
              <Badge variant="muted">Version</Badge>
            ) : null}
          </div>
          <p className="row-start-2 pl-6 text-xs text-muted-foreground">
            {entry.type === "directory"
              ? `${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"}`
              : "File"}
            {" · "}
            {formatMtime(entry.mtime, timeZone)}
          </p>
          <div className="col-start-2 row-start-2 text-right font-medium tabular-nums sm:row-start-1">{entry.size}</div>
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
    <Alert
      variant="info"
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 [&>svg]:translate-y-0"
    >
      <Loader2Icon className="shrink-0 animate-spin" aria-hidden />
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
      <CancelRunButton historyId={run.id} className="text-foreground" />
    </Alert>
  )
}

type RunningHistoryRow = {
  id: string
  status: string
  startTime: string
  live?: boolean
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
  const latestAvailableRun = useLatestAvailableRun(backupId)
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
        destinationServer: backup.destinationServer
          ? {
              host: backup.destinationServer.host,
              port: backup.destinationServer.port,
              username: backup.destinationServer.username,
            }
          : null,
        destinationS3Profile: backup.destinationS3Profile
          ? {
              endpoint: backup.destinationS3Profile.endpoint,
              bucket: backup.destinationS3Profile.bucket,
            }
          : null,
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

  const showSourceCommands = backup ? sourceSupportsCommands(backup) : false
  const showSourceExcludePatterns = backup
    ? sourceSupportsExcludePatterns(backup)
    : false
  const excludePatterns = showSourceExcludePatterns
    ? excludePatternList(backup?.excludePatterns ?? "")
    : []
  const includePaths = (backup?.includePaths ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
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
          <FolderIcon className="mx-auto mb-3 size-10 text-muted-foreground" />
          <h2 className="text-base font-semibold">Backup not found</h2>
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
          errorIcon={<FolderIcon className="size-8 text-destructive" />}
          emptyIcon={<FolderIcon className="size-8 text-muted-foreground" />}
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
                  <div className="space-y-4">
                    <DetailFields>
                      <DetailField label="From" wide>
                        {isLinkedCopy ? (
                          <EndpointValue
                            icon={
                              <CopyIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            }
                            name={
                              <>
                                Copy of{" "}
                                <Link
                                  href={`/backups/${backup.copyOfConfigId}`}
                                  className="underline underline-offset-2 hover:no-underline"
                                >
                                  {linkedCopyParentName}
                                </Link>
                              </>
                            }
                            detail="The parent&apos;s output"
                          />
                        ) : (
                          <EndpointValue
                            icon={<EndpointGlyph kind={sourceKindOf(backup)} />}
                            name={sourceEndpointName(backup)}
                            detail={<PathText path={sourcePathLabel(backup)} />}
                          />
                        )}
                      </DetailField>
                      <DetailField label="To" wide>
                        <EndpointValue
                          icon={<EndpointGlyph kind={destinationKindOf(backup)} />}
                          name={destinationEndpointName(backup)}
                          detail={<PathText path={backup.destinationPath} />}
                        />
                      </DetailField>
                      <DetailField label="Source type">
                        {isLinkedCopy ? "Linked copy" : sourceTypeLabel(backup)}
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
                            className="md:h-7 md:text-xs"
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
                      <DetailField label="Schedule">
                        {isLinkedCopy
                          ? `Runs after ${linkedCopyParentName}`
                          : `${scheduleLabel} (${backup.schedule})`}
                      </DetailField>
                      <DetailField label="Next run">
                        {isLinkedCopy ? (
                          <span className={backup.enabled ? undefined : "text-muted-foreground"}>
                            {backup.enabled
                              ? `After each successful run of ${linkedCopyParentName}`
                              : "Paused"}
                          </span>
                        ) : backup.enabled ? (
                          <>
                            {backup.nextRunFormatted || "—"}
                            {backup.timezone ? (
                              <span className="text-muted-foreground"> ({backup.timezone})</span>
                            ) : null}
                          </>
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
                      {destinationKindOf(backup) === "peer" ? (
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
                    </DetailFields>
                    <DetailFields className="grid-cols-2 border-t pt-4 text-balance lg:grid-cols-3">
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
                      <DetailField label="Versioning">
                        {backup.enableVersioning
                          ? `Enabled (${describeVersionRetention(
                              versionRetentionPolicyFromConfig(backup)
                            )})`
                          : "Disabled"}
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
                      {backup.deleteExtraneous ? (
                        <DetailField label="Mirror deletes" wide>
                          On — destination files missing at source are removed (rsync --delete)
                        </DetailField>
                      ) : null}
                      <DetailField label="Retention preview" wide>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                          <RetentionPreviewButton backupId={backup.id} />
                          <p className="min-w-48 flex-1 text-xs text-muted-foreground">
                            Shows which versions or archives the next successful run would
                            delete. Reads only.
                          </p>
                        </div>
                      </DetailField>
                    </DetailFields>
                    {excludePatterns.length > 0 ||
                    includePaths.length > 0 ||
                    (showSourceCommands &&
                      (backup.preBackupCommands ||
                        backup.postBackupCommands ||
                        backup.onFailureCommands)) ? (
                      <DetailFields className="border-t pt-4">
                        {includePaths.length > 0 ? (
                          <DetailField label="Only these folders" wide>
                            <ul className="mt-1 flex flex-wrap gap-1.5">
                              {includePaths.map((path, index) => (
                                <li
                                  key={`${path}-${index}`}
                                  className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs [overflow-wrap:anywhere]"
                                >
                                  {path}
                                </li>
                              ))}
                            </ul>
                          </DetailField>
                        ) : null}
                        {excludePatterns.length > 0 ? (
                          <DetailField label="Exclude patterns" wide>
                            <ul className="mt-1 flex flex-wrap gap-1.5">
                              {excludePatterns.map((pattern, index) => (
                                <li
                                  key={`${pattern}-${index}`}
                                  className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs [overflow-wrap:anywhere]"
                                >
                                  {pattern}
                                </li>
                              ))}
                            </ul>
                          </DetailField>
                        ) : null}
                        {showSourceCommands && backup.preBackupCommands ? (
                          <CommandsField
                            label="Pre-backup commands"
                            value={backup.preBackupCommands}
                          />
                        ) : null}
                        {showSourceCommands && backup.postBackupCommands ? (
                          <CommandsField
                            label="Post-backup commands"
                            value={backup.postBackupCommands}
                          />
                        ) : null}
                        {showSourceCommands && backup.onFailureCommands ? (
                          <CommandsField
                            label="On-failure commands"
                            value={backup.onFailureCommands}
                          />
                        ) : null}
                      </DetailFields>
                    ) : null}
                  </div>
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

                  {isInstanceBackup ? (
                    <a
                      href={`/api/backups/${backup.id}/recovery-sheet`}
                      download
                      title="Download a plain-text checklist of what you need to recover this instance (no secrets)"
                      className={detailActionSecondaryClassName}
                    >
                      <DownloadIcon />
                      Recovery sheet
                    </a>
                  ) : null}

                  {latestAvailableRun ? (
                    <HistoryFilesDialog entry={latestAvailableRun}>
                      <DetailActionButton
                        type="button"
                        title="Files of the latest available run"
                      >
                        <FolderOpenIcon />
                        Browse files
                      </DetailActionButton>
                    </HistoryFilesDialog>
                  ) : null}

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

                  {!isLinkedCopy && destinationKindOf(backup) !== "peer" ? (
                    <StoredRunsButton backupId={backup.id} />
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
                  <div className="mt-3 border-t pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium">
                        Validation{" "}
                        {displayedValidation.ok ? (
                          <span className="text-emerald-700 dark:text-emerald-400">
                            passed
                          </span>
                        ) : (
                          <span className="text-destructive">failed</span>
                        )}
                      </p>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setChecksToggle(!checksExpanded)}
                        aria-expanded={checksExpanded}
                        aria-controls="validation-checks"
                        className="-my-1.5 -mr-3 text-muted-foreground"
                      >
                        {checksExpanded ? "Hide" : "Details"}
                      </Button>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {displayedValidation.at
                        ? formatInTimezone(new Date(displayedValidation.at), timezone)
                        : "Just now"}
                      {" · "}
                      {validationSummary(displayedValidation.checks)}
                    </p>
                    <ul
                      id="validation-checks"
                      hidden={!checksExpanded}
                      className="mt-2 divide-y border-t text-sm"
                    >
                      {displayedValidation.checks.map((check) => (
                        <li
                          key={check.id}
                          className="flex gap-2 py-2"
                        >
                          {check.status === "pass" ? (
                            <CheckCircle2Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          ) : check.status === "warn" ? (
                            <AlertTriangleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                          ) : (
                            <XCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                          )}
                          <div className="min-w-0">
                            <div className="text-sm font-medium leading-tight">
                              {check.label}
                            </div>
                            <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                              {check.message}
                            </p>
                            <RestrictedShellHelp message={check.message} />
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
                <SectionCard
                  title="Linked copies"
                  description="A copy re-lands this backup's latest successful output to a second destination after every run (3-2-1). A failing copy never affects this backup."
                  action={
                    addCopyIssue ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled
                        title={`${linkedCopyParentIssueTitle(addCopyIssue)}: ${addCopyIssue.message}`}
                      >
                        <PlusIcon />
                        Add copy
                      </Button>
                    ) : (
                      <Button asChild variant="outline" size="sm">
                        <Link href={`/backups/new?copyOf=${backup.id}`}>
                          <PlusIcon />
                          Add copy
                        </Link>
                      </Button>
                    )
                  }
                >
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
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              <PathText path={copyDestinationLabel(copy)} />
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
                </SectionCard>
              )}
              <SectionCard
                title={
                  destinationKindOf(backup) === "local"
                    ? "On-disk backups"
                    : "Destination storage"
                }
                description={
                  destinationKindOf(backup) === "server"
                    ? "Destination is on a remote server — totals come from the run history, not a disk walk."
                    : destinationKindOf(backup) === "s3"
                      ? "Destination is an S3 prefix — totals come from the run history, not an object listing."
                      : destinationKindOf(backup) === "peer"
                        ? `Destination is on ${friendName}'s computer — totals come from the run history.`
                        : "Summary of files stored at this destination on the LazyBackup host."
                }
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void refreshStorage()}
                    disabled={storageQuery.isFetching || storageRefreshing}
                  >
                    <RefreshCwIcon
                      className={cn(
                        (storageQuery.isFetching || storageRefreshing) && "animate-spin"
                      )}
                    />
                    Refresh
                  </Button>
                }
              >
                <QueryState
                  query={storageQuery}
                  dataLabel="on-disk backups"
                  errorIcon={<HardDriveIcon className="size-8 text-destructive" />}
                  emptyIcon={
                    <HardDriveIcon className="size-8 text-muted-foreground" />
                  }
                  emptyMessage="No storage summary available"
                  isDataEmpty={(data) => !data}
                >
                  {storage && (
                    <div className="space-y-4">
                      {!storage.exists ? (
                        <p className="text-sm text-muted-foreground">
                          Destination path not found yet. It is created when the
                          first backup runs.
                        </p>
                      ) : (
                        <>
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="text-2xl font-bold tabular-nums">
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
                            <p className="mt-1 font-mono text-xs text-muted-foreground">
                              <PathText path={storage.path} />
                            </p>
                            {storage.remote && storage.remoteServerName ? (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {storage.remoteServerName}
                              </p>
                            ) : null}
                            {storage.warning ? (
                              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                                {storage.warning}
                              </p>
                            ) : null}
                          </div>

                          {storage.dedup ? (
                            <div className="rounded-md bg-muted/50 px-3 py-2 text-sm">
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

                          <dl className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-4">
                            <StorageStat label="Files" value={storage.fileCount} />
                            <StorageStat label="Folders" value={storage.directoryCount} />
                            <StorageStat
                              label="Versioning"
                              value={
                                storage.versioning.enabled
                                  ? backup.versionRetentionMode === "gfs"
                                    ? `${storage.versioning.versionCount} (smart)`
                                    : `${storage.versioning.versionCount}/${
                                        storage.versioning.versionsToKeep ?? "—"
                                      }`
                                  : "Off"
                              }
                            />
                            <StorageStat
                              label="Last modified"
                              value={formatMtime(storage.lastModified, timezone)}
                            />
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
                                showVersionTag={listingEntries !== storage.versioning.versions}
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
              </SectionCard>
            </ResourceDetailLayout>
            </>
          ) : null}
        </QueryState>
      )}
    </div>
  )
}

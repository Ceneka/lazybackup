"use client"

import { HistoryDownloadButton } from "@/components/history-download-button"
import { HistoryFilesDialog } from "@/components/history-files-dialog"
import { CancelRunButton } from "@/components/history-cancel-button"
import { ArtifactDamageAlert } from "@/components/artifact-damage-badge"
import { HistoryRetryBadge } from "@/components/history-retry-badge"
import { LiveLogPanel } from "@/components/live-log-panel"
import { RestrictedShellHelp } from "@/components/restricted-shell-help"
import {
  HistoryRestoreButton,
  type HistoryRestoreResult,
} from "@/components/history-restore-button"
import {
  DetailField,
  DetailFields,
  ResourcePageHeader,
} from "@/components/resource-detail-layout"
import { RestoreLogDialog } from "@/components/restore-log-dialog"
import {
  RestoreStatusBadge,
  RestoreTargetText,
} from "@/components/restore-run-display"
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card"
import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import {
  DetailActionButton,
  DetailActionLink,
  DetailActions,
  DetailActionsDivider,
  detailActionDestructiveClassName,
} from "@/components/ui/detail-actions"
import { QueryState } from "@/components/ui/query-state"
import { DeliveryBadge } from "@/components/peer/delivery-badge"
import {
  destinationEndpointName,
  sourceEndpointName,
  sourcePathLabel,
} from "@/lib/backup/endpoint-display"
import {
  deliveryErrorFor,
  deriveDeliveryState,
  historyDisplayStats,
  peerIdForHistoryRow,
} from "@/lib/backup/delivery-state"
import { parseBackupSkippedSymlinks, splitBackupLog } from "@/lib/backup/log-format"
import { listRunWarnings } from "@/lib/backup/run-warnings"
import { historyArtifactIsEncrypted } from "@/lib/backup/restore-snapshot"
import {
  historyActionAvailability,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import { copyToClipboard } from "@/lib/clipboard"
import { formatCount, formatDuration } from "@/lib/format/duration"
import {
  useDeleteHistory,
  useHistoryDetail,
  useHistoryList,
  useLatestAvailableRun,
} from "@/lib/hooks/useHistory"
import { pickActiveRunningRun } from "@/lib/backup/run-status"
import { startBackup } from "@/lib/hooks/useBackups"
import { useLiveRunLog } from "@/lib/hooks/useLiveRunLog"
import { usePeers } from "@/lib/hooks/usePeers"
import { useCancelRestore, useRestoreRuns } from "@/lib/hooks/useRestores"
import {
  friendAppKind,
  friendAppLabel,
  historyDeleteCopy,
  peerObjectKeyFromArtifactPath,
  resolveFriendName,
  resolvePeer,
} from "@/lib/peer/friend-copy"
import { formatBytes } from "@/lib/utils"
import { format, isSameDay } from "date-fns"
import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  FolderOpenIcon,
  HistoryIcon,
  PlayIcon,
  RotateCcwIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react"
import { useParams, useRouter } from "next/navigation"
import { Fragment, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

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
  return <Badge variant="muted" className="capitalize">{status}</Badge>
}

function statusBadge(
  status: string,
  mailboxPending?: boolean,
  retry?: {
    retryState?: "pending" | "scheduled" | "recovered" | "exhausted" | null
    retryAt?: string | null
    recoveredByHistoryId?: string | null
  }
) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {runStatusBadge(status)}
      {mailboxPending ? (
        <Badge variant="warning" className="gap-1">
          <ClockIcon className="h-3 w-3" aria-hidden />
          Waiting for bro
        </Badge>
      ) : null}
      <HistoryRetryBadge
        retryState={retry?.retryState}
        retryAt={retry?.retryAt}
        recoveredByHistoryId={retry?.recoveredByHistoryId}
      />
    </div>
  )
}

/** The no-break space keeps "AM"/"PM" with its time when the value wraps. */
const DATE_TIME_FORMAT = "MMM d, yyyy, h:mm\u00a0a"

const logBlockClassName =
  "max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-3 font-mono text-xs leading-relaxed"

/** A path that wraps after its slashes before it splits a folder name. */
function PathText({ path }: { path: string }) {
  return (
    <span className="[overflow-wrap:anywhere]">
      {path.split("/").map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? (
            <>
              /<wbr />
            </>
          ) : null}
          {part}
        </Fragment>
      ))}
    </span>
  )
}

function EndpointLine({
  name,
  path,
  arrow = false,
}: {
  name: string
  path?: string | null
  arrow?: boolean
}) {
  return (
    <p>
      {arrow ? (
        <ArrowRightIcon
          className="mr-1.5 inline size-3.5 align-[-2px] text-muted-foreground"
          aria-hidden
        />
      ) : null}
      {name}
      {path ? (
        <span className="text-muted-foreground">
          {" · "}
          <PathText path={path} />
        </span>
      ) : null}
    </p>
  )
}

function safeHistoryReturnTo(value: string | null): string {
  if (!value || !/^\/history(?:[/?#]|$)/.test(value)) return "/history"
  return value
}

/** Live phase/log + cancel action for a running restore row. */
function RestoreRunLiveProgress({ restoreId }: { restoreId: string }) {
  const live = useLiveRunLog("restore", restoreId)
  const cancelRestore = useCancelRestore()
  const log = live.data?.log ?? ""
  const phase = live.data?.phase ?? null
  return (
    <div className="mt-2 space-y-2">
      <LiveLogPanel
        log={log}
        phase={phase || "restoring"}
        maxHeightClassName="max-h-40"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={cancelRestore.isPending}
        onClick={() => cancelRestore.mutate(restoreId)}
      >
        {cancelRestore.isPending ? "Cancelling…" : "Cancel restore"}
      </Button>
    </div>
  )
}

export default function HistoryDetailPage() {
  const router = useRouter()
  const params = useParams()
  const id = params.id as string

  const query = useHistoryDetail(id)
  const { mutate: deleteHistory, isPending: isDeleting } = useDeleteHistory()
  const restoresQuery = useRestoreRuns({ historyId: id, limit: 20 })
  const runningQuery = useHistoryList(
    { configId: query.data?.configId ?? "__none__", status: "running" },
    { limit: 5, offset: 0 }
  )
  const configIsRunning = Boolean(
    pickActiveRunningRun(
      (runningQuery.data?.history ?? []) as Array<{
        id: string
        status: string
        startTime: string
        live?: boolean
      }>
    )
  )
  const [rerunPending, setRerunPending] = useState(false)
  const handleRunAgain = async () => {
    const configId = query.data?.configId
    if (!configId) return
    setRerunPending(true)
    try {
      const outcome = await startBackup(configId)
      if (outcome.attached) {
        toast.info("A run is already in progress — following it")
      }
      router.push(`/history/${outcome.historyId}`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to start backup")
    } finally {
      setRerunPending(false)
    }
  }

  const [backHref, setBackHref] = useState("/history")
  const [restoreResult, setRestoreResult] = useState<
    (HistoryRestoreResult & { at: string }) | null
  >(null)
  const [restoreLogId, setRestoreLogId] = useState<string | null>(null)
  const restoreResultRef = useRef<HTMLDivElement | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const isRunning =
    query.data?.status === "running" && !query.data?.endTime
  const backupLiveLog = useLiveRunLog("backup", id, isRunning)
  const liveLogText =
    backupLiveLog.data?.log ||
    (query.data?.liveLog ? query.data.logOutput ?? "" : "")
  const livePhase =
    backupLiveLog.data?.phase || query.data?.livePhase || null
  const isRetrying =
    query.data?.status === "failed" &&
    (query.data?.retryState === "pending" ||
      query.data?.retryState === "scheduled")

  // Preserve the list's filters/page on Back without needing useSearchParams.
  useEffect(() => {
    const returnTo = new URLSearchParams(window.location.search).get("returnTo")
    setBackHref(safeHistoryReturnTo(returnTo))
    setRestoreResult(null)
  }, [id])

  useEffect(() => {
    if (!isRunning) return
    setNow(Date.now())
    const handle = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(handle)
  }, [isRunning])

  useEffect(() => {
    if (!restoreResult) return
    restoreResultRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    })
  }, [restoreResult])

  const handleDelete = () => {
    deleteHistory(id, {
      onSuccess: () => {
        router.push(backHref)
      },
    })
  }

  const handleCopyError = async () => {
    const message = query.data?.errorMessage
    if (!message) return
    const copied = await copyToClipboard(message)
    if (copied) {
      toast.success("Error copied")
    } else {
      toast.error("Could not copy — select the text and copy manually")
    }
  }

  const eligibility = query.data ? restoreEligibilityFromHistory(query.data) : null
  const actions = eligibility ? historyActionAvailability(eligibility) : null
  const canRestore = actions?.canRestore ?? false
  const canDownload = actions?.canDownload ?? false
  const restoreBlockReason = actions?.note ?? null
  const latestAvailableRun = useLatestAvailableRun(
    query.data?.artifactRemoved ? query.data.configId : null
  )

  const restoreSourceType =
    eligibility?.sourceType || query.data?.backupConfig?.sourceType || "path"
  const canBrowseFiles = Boolean(query.data) && (actions?.canBrowseFiles ?? false)
  const restoreLabel =
    restoreSourceType === "database"
      ? "Restore DB"
      : restoreSourceType === "path"
        ? "Restore path"
        : restoreSourceType === "git_repo"
          ? "Restore Git"
          : "Restore volume"

  const config = query.data?.backupConfig ?? null
  const startMs = query.data?.startTime
    ? new Date(query.data.startTime).getTime()
    : null
  const endMs = query.data?.endTime ? new Date(query.data.endTime).getTime() : null
  const durationText =
    startMs != null && Number.isFinite(startMs)
      ? endMs != null && Number.isFinite(endMs)
        ? formatDuration(endMs - startMs)
        : isRunning
          ? `Running for ${formatDuration(now - startMs)}`
          : "—"
      : "—"
  const isEncrypted = Boolean(
    query.data && historyArtifactIsEncrypted(query.data)
  )
  const sourcePathText = config ? sourcePathLabel(config) : ""

  const peersQuery = usePeers()
  const peers = peersQuery.data?.peers || []
  const entry = query.data
  const peerId = entry
    ? peerIdForHistoryRow({
        artifactPath: entry.artifactPath,
        destinationPeerId: entry.backupConfig?.destinationPeerId,
        destinationPeer: entry.backupConfig?.destinationPeer,
      })
    : null
  const friendName = resolveFriendName(peers, peerId)
  const deleteCopy = historyDeleteCopy({
    artifactPath: entry?.artifactPath,
    artifactRemoved: entry?.artifactRemoved,
    friendName,
  })
  const friendPeer = resolvePeer(peers, peerId)
  const friendApp = friendAppLabel(friendPeer ? friendAppKind(friendPeer) : null)
  const deliveryState = entry
    ? deriveDeliveryState({
        status: entry.status,
        deliveryState: entry.deliveryState,
        mailboxPending: entry.mailboxPending,
        deliveryError: entry.deliveryError,
        artifactPath: entry.artifactPath,
        destinationKind: entry.backupConfig?.destinationKind,
      })
    : null
  const deliveryError = entry
    ? deliveryErrorFor({
        deliveryError: entry.deliveryError,
        mailboxError: (entry as { mailboxError?: string | null }).mailboxError,
      })
    : null
  const stats = entry
    ? historyDisplayStats({
        fileCount: entry.fileCount,
        totalSize: entry.totalSize,
        artifactPath: entry.artifactPath,
        logOutput: entry.logOutput,
      })
    : null
  const peerObjectKey = peerObjectKeyFromArtifactPath(entry?.artifactPath)
  const peerFolder = peerObjectKey?.includes("/")
    ? peerObjectKey.slice(0, peerObjectKey.lastIndexOf("/"))
    : null
  const isPeerRun = Boolean(peerId)
  const filesText =
    entry?.fileCount != null &&
    (!stats?.filesLabel || stats.filesLabel === String(entry.fileCount))
      ? formatCount(entry.fileCount)
      : (stats?.filesLabel ?? "—")
  const skippedSymlinks = parseBackupSkippedSymlinks(entry?.logOutput).count
  const warnings = entry?.hasWarnings ? listRunWarnings(entry.logOutput) : null
  // The skipped links have their own notice.
  const warningLines = (warnings?.lines ?? [])
    .filter((line) => !(skippedSymlinks > 0 && line.includes("symlink(s)")))
    .map((line) => line.replace(/^warning: /i, "").replace(/:$/, ""))
  const moreWarnings = warnings ? warnings.total - warnings.lines.length : 0
  const hasRunSections =
    isRunning ||
    Boolean(entry?.logOutput) ||
    Boolean(restoresQuery.data?.restores?.length)

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-2">
        <ResourcePageHeader
          backHref={backHref}
          backLabel="Back to history"
          title="Backup Details"
        />
        {isRunning ? <CancelRunButton historyId={id} /> : null}
      </div>

      <QueryState
        query={query}
        dataLabel="backup history details"
        errorIcon={<HistoryIcon className="h-12 w-12 text-destructive" />}
      >
        {query.data && (
          <div className="space-y-4 sm:space-y-6">
            {query.data.status === "failed" && query.data.errorMessage ? (
              <Alert variant={isRetrying ? "warning" : "destructive"}>
                <AlertCircleIcon aria-hidden />
                <div className="col-start-2 flex min-w-0 items-start justify-between gap-2">
                  <AlertTitle className="min-w-0">
                    {query.data.retryState === "recovered"
                      ? "Backup failed — recovered by retry"
                      : isRetrying
                        ? "Backup failed — retrying automatically"
                        : "Backup failed"}
                  </AlertTitle>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="-mt-1.5 -mr-2 hover:bg-current/10 hover:text-current"
                    onClick={() => void handleCopyError()}
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    Copy
                  </Button>
                </div>
                <AlertDescription className="block min-w-0">
                  <span className="block max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
                    {query.data.errorMessage}
                  </span>
                  <RestrictedShellHelp message={query.data.errorMessage} />
                  <p className="mt-2 text-xs">
                    <a
                      href="https://github.com/Ceneka/lazybackup/blob/main/docs/troubleshooting.md#a-run-failed"
                      target="_blank"
                      rel="noreferrer"
                      className="underline underline-offset-4"
                    >
                      Help with failed runs
                    </a>
                  </p>
                </AlertDescription>
              </Alert>
            ) : null}

            {skippedSymlinks > 0 ? (
              <Alert variant="warning">
                <AlertTitle>
                  {skippedSymlinks === 1
                    ? "1 symbolic link is not in this backup"
                    : `${skippedSymlinks} symbolic links are not in this backup`}
                </AlertTitle>
                <AlertDescription>
                  The run log lists them. Links to an absolute path or outside
                  the backed-up folder are left out, and S3 cannot store links
                  at all.
                </AlertDescription>
              </Alert>
            ) : null}
            {warningLines.length > 0 ? (
              <Alert variant="warning">
                <AlertTitle>This backup finished with warnings</AlertTitle>
                <AlertDescription className="min-w-0">
                  <ul className="min-w-0 space-y-1 break-words">
                    {warningLines.map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                  {moreWarnings > 0 ? (
                    <p>…and {formatCount(moreWarnings)} more.</p>
                  ) : null}
                  <p>The run log has the details.</p>
                </AlertDescription>
              </Alert>
            ) : null}
            {query.data.artifactDamage ? (
              <ArtifactDamageAlert
                damage={query.data.artifactDamage}
                backupId={query.data.configId}
              />
            ) : null}

            {restoreResult ? (
              <div ref={restoreResultRef}>
                <Alert
                  variant={
                    restoreResult.status === "success" ? "success" : "destructive"
                  }
                  aria-live="polite"
                >
                  {restoreResult.status === "success" ? (
                    <CheckCircle2Icon aria-hidden />
                  ) : (
                    <AlertCircleIcon aria-hidden />
                  )}
                  <div className="col-start-2 flex items-start justify-between gap-2">
                    <AlertTitle>
                      {restoreResult.status === "success"
                        ? "Restore completed"
                        : "Restore failed"}
                    </AlertTitle>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="-mt-1.5 -mr-2"
                      onClick={() => setRestoreResult(null)}
                      aria-label="Dismiss restore result"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <AlertDescription className="min-w-0 space-y-2">
                    <p className="break-words">
                      {restoreResult.message}
                    </p>
                    <p className="text-xs">
                      {format(new Date(restoreResult.at), "PPp")}
                    </p>
                    {restoreResult.log ? (
                      <details open className="w-full min-w-0">
                        <summary className="cursor-pointer text-xs font-medium">
                          Restore output
                        </summary>
                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-current/5 p-3 font-mono text-xs">
                          {restoreResult.log}
                        </pre>
                      </details>
                    ) : null}
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}

            <div className="grid grid-cols-1 items-start gap-4 sm:gap-6 md:grid-cols-[minmax(0,1fr)_18rem] md:grid-rows-[auto_1fr] lg:grid-cols-[minmax(0,1fr)_22rem]">
              <Card>
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                    <span className="min-w-0 break-words">
                      {config?.name || "Unknown Backup"}
                    </span>
                    {deliveryState ? (
                      <DeliveryBadge
                        state={deliveryState}
                        friendName={friendName}
                        error={deliveryError}
                      />
                    ) : (
                      statusBadge(
                        query.data.status,
                        Boolean(query.data.mailboxPending),
                        {
                          retryState: query.data.retryState,
                          retryAt: query.data.retryAt,
                          recoveredByHistoryId: query.data.recoveredByHistoryId,
                        }
                      )
                    )}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <DetailFields className="grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-x-4 lg:grid-cols-3">
                    <DetailField label="Started">
                      {startMs != null && Number.isFinite(startMs) ? (
                        <time
                          dateTime={new Date(startMs).toISOString()}
                          title={format(new Date(startMs), "PPPPpp")}
                        >
                          {format(new Date(startMs), DATE_TIME_FORMAT)}
                        </time>
                      ) : (
                        "—"
                      )}
                    </DetailField>
                    <DetailField label="Completed">
                      {endMs != null && Number.isFinite(endMs) ? (
                        <time
                          dateTime={new Date(endMs).toISOString()}
                          title={format(new Date(endMs), "PPPPpp")}
                        >
                          {format(
                            new Date(endMs),
                            startMs != null && isSameDay(startMs, endMs)
                              ? "h:mm a"
                              : DATE_TIME_FORMAT
                          )}
                        </time>
                      ) : isRunning ? (
                        "In progress"
                      ) : (
                        "—"
                      )}
                    </DetailField>
                    <DetailField label="Duration" className="tabular-nums">
                      {durationText}
                    </DetailField>
                    <DetailField label="Total Size">
                      {stats?.sizeBytes != null
                        ? formatBytes(stats.sizeBytes)
                        : query.data.totalSize != null
                          ? formatBytes(query.data.totalSize)
                          : "—"}
                    </DetailField>
                    <DetailField label="Files">{filesText}</DetailField>
                    {query.data.transferMode ? (
                      <DetailField label="Transfer">
                        <Badge
                          variant={
                            query.data.transferMode === "direct"
                              ? "success"
                              : "muted"
                          }
                          title={query.data.transferModeReason || undefined}
                        >
                          {query.data.transferMode === "direct"
                            ? "Direct"
                            : "Relay"}
                        </Badge>
                      </DetailField>
                    ) : null}

                    <DetailField label="Source → Destination" wide>
                      {config ? (
                        <div className="space-y-1">
                          <EndpointLine
                            name={sourceEndpointName(config)}
                            path={sourcePathText}
                          />
                          <EndpointLine
                            arrow
                            name={destinationEndpointName(config)}
                            path={config.destinationPath}
                          />
                        </div>
                      ) : (
                        "—"
                      )}
                    </DetailField>

                    {isPeerRun ? (
                      <DetailField label="Destination" wide>
                        <p>
                          {deliveryState === "waiting"
                            ? `Waiting for ${friendName}'s ${friendApp} — saved on this server, not yet on their disk.`
                            : deliveryState === "failed"
                              ? deliveryError ||
                                `This run could not be delivered to ${friendName}'s ${friendApp}.`
                              : deliveryState === "stored"
                                ? `Stored on ${friendName}'s ${friendApp}.`
                                : "This run did not finish — no off-site copy was recorded."}
                        </p>
                        {deliveryState === "waiting" &&
                        query.data.deliveryProgress &&
                        query.data.deliveryProgress.total > 0 ? (
                          <p className="text-muted-foreground">
                            {query.data.deliveryProgress.delivered} of{" "}
                            {query.data.deliveryProgress.total} files delivered
                          </p>
                        ) : null}
                        {peerFolder || query.data.artifactPath ? (
                          <details className="mt-1 text-xs text-muted-foreground">
                            <summary className="cursor-pointer select-none py-1">
                              Technical details
                            </summary>
                            <div className="mt-1 space-y-1">
                              {peerFolder ? (
                                <p>
                                  Folder:{" "}
                                  <span className="font-mono">
                                    <PathText path={peerFolder} />
                                  </span>
                                </p>
                              ) : null}
                              {query.data.artifactPath ? (
                                <p className="font-mono">
                                  <PathText path={query.data.artifactPath} />
                                </p>
                              ) : null}
                            </div>
                          </details>
                        ) : null}
                      </DetailField>
                    ) : query.data.artifactPath ? (
                      <DetailField label="Artifact" wide>
                        <span className="font-mono text-[13px]">
                          <PathText path={query.data.artifactPath} />
                        </span>
                        {isEncrypted ? (
                          <span className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <Badge variant="muted">Encrypted (.age)</Badge>
                            Restore decrypts on this host
                          </span>
                        ) : null}
                      </DetailField>
                    ) : null}
                  </DetailFields>
                </CardContent>
              </Card>

              <div className="w-full min-w-0 self-start md:col-start-2 md:row-span-2 md:row-start-1">
                <Card>
                  <CardHeader>
                    <CardTitle>Actions</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <DetailActions>
                      {query.data.status === "failed" && (
                        <DetailActionButton
                          type="button"
                          variant="default"
                          disabled={
                            rerunPending ||
                            configIsRunning ||
                            !query.data.backupConfig
                          }
                          title={
                            !query.data.backupConfig
                              ? "This backup was deleted"
                              : configIsRunning
                                ? "This backup is already running"
                                : undefined
                          }
                          onClick={() => void handleRunAgain()}
                        >
                          <PlayIcon />
                          {rerunPending ? "Starting…" : "Run again"}
                        </DetailActionButton>
                      )}
                      {config?.id && (
                        <DetailActionLink
                          href={`/backups/${config.id}`}
                          variant="secondary"
                          className={actions?.viewBackupFullWidth ? "col-span-2" : undefined}
                        >
                          <FolderIcon />
                          View backup
                        </DetailActionLink>
                      )}

                      {canRestore && query.data && (
                        <HistoryRestoreButton
                          entry={query.data}
                          onRestored={(result) =>
                            setRestoreResult({
                              ...result,
                              at: new Date().toISOString(),
                            })
                          }
                        >
                          <DetailActionButton type="button" variant="ghost">
                            <RotateCcwIcon />
                            {restoreLabel}
                          </DetailActionButton>
                        </HistoryRestoreButton>
                      )}

                      {canDownload && query.data && (
                        <HistoryDownloadButton entry={query.data} />
                      )}

                      {canBrowseFiles && query.data && (
                        <HistoryFilesDialog
                          entry={query.data}
                          onRestored={(result) =>
                            setRestoreResult({
                              ...result,
                              at: new Date().toISOString(),
                            })
                          }
                        >
                          <DetailActionButton type="button" variant="ghost">
                            <FolderOpenIcon />
                            Browse files
                          </DetailActionButton>
                        </HistoryFilesDialog>
                      )}

                      {!canRestore && restoreBlockReason && (
                        <p className="col-span-2 text-sm text-muted-foreground">
                          {restoreBlockReason}
                        </p>
                      )}

                      {query.data?.artifactRemoved && latestAvailableRun && (
                        <DetailActionLink
                          href={`/history/${latestAvailableRun.id}`}
                          className="col-span-2"
                        >
                          <FolderOpenIcon />
                          Open latest available run
                        </DetailActionLink>
                      )}

                      <DetailActionsDivider />

                      <DeleteConfirmationDialog
                        title={deleteCopy.title}
                        description={deleteCopy.description}
                        onDelete={handleDelete}
                        isDeleting={isDeleting}
                        buttonText="Delete"
                        triggerButtonClassName={detailActionDestructiveClassName}
                      />
                    </DetailActions>
                  </CardContent>
                </Card>
              </div>

              {hasRunSections ? (
                <div className="min-w-0 space-y-4 sm:space-y-6">
                  {isRunning ? (
                    <Card>
                      <CardHeader>
                        <CardTitle>Live log</CardTitle>
                        <CardDescription>
                          {livePhase
                            ? `Current phase: ${livePhase}`
                            : "The run is in progress; output streams here as it happens."}
                        </CardDescription>
                      </CardHeader>
                      <CardContent>
                        <LiveLogPanel log={liveLogText} phase={livePhase} />
                      </CardContent>
                    </Card>
                  ) : null}

                  {query.data.logOutput && (
                    <Card>
                      <CardHeader>
                        <CardTitle>Log Output</CardTitle>
                      </CardHeader>
                      <CardContent>
                        <Accordion
                          type="single"
                          collapsible
                          defaultValue="transfer"
                          className="-my-2"
                        >
                          {(() => {
                            const { preBackup, transfer, fileRetention, postBackup, onFailure } =
                              splitBackupLog(query.data.logOutput ?? "")

                            return (
                              <>
                                {preBackup && (
                                  <AccordionItem value="pre-backup">
                                    <AccordionTrigger className="py-2.5">
                                      Pre-backup command output
                                    </AccordionTrigger>
                                    <AccordionContent>
                                      <div className={logBlockClassName}>
                                        {preBackup}
                                      </div>
                                    </AccordionContent>
                                  </AccordionItem>
                                )}

                                <AccordionItem value="transfer">
                                  <AccordionTrigger className="py-2.5">
                                    Run log
                                  </AccordionTrigger>
                                  <AccordionContent>
                                    <div className={logBlockClassName}>
                                      {transfer}
                                    </div>
                                  </AccordionContent>
                                </AccordionItem>

                                {fileRetention && (
                                  <AccordionItem value="file-retention">
                                    <AccordionTrigger className="py-2.5">File Retention</AccordionTrigger>
                                    <AccordionContent>
                                      <div className={logBlockClassName}>
                                        {fileRetention}
                                      </div>
                                    </AccordionContent>
                                  </AccordionItem>
                                )}

                                {postBackup && (
                                  <AccordionItem value="post-backup">
                                    <AccordionTrigger className="py-2.5">
                                      Post-backup command output
                                    </AccordionTrigger>
                                    <AccordionContent>
                                      <div className={logBlockClassName}>
                                        {postBackup}
                                      </div>
                                    </AccordionContent>
                                  </AccordionItem>
                                )}

                                {onFailure && (
                                  <AccordionItem value="on-failure">
                                    <AccordionTrigger className="py-2.5">
                                      On-failure command output
                                    </AccordionTrigger>
                                    <AccordionContent>
                                      <div className={logBlockClassName}>
                                        {onFailure}
                                      </div>
                                    </AccordionContent>
                                  </AccordionItem>
                                )}
                              </>
                            )
                          })()}
                        </Accordion>
                      </CardContent>
                    </Card>
                  )}

                  {restoresQuery.data?.restores?.length ? (
                    <Card>
                      <CardHeader>
                        <CardTitle>Restores from this run</CardTitle>
                        <CardDescription>
                          Every attempt is recorded so you can verify what was
                          written and where.
                        </CardDescription>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        {restoresQuery.data.restores.map((run) => (
                          <div
                            key={run.id}
                            className="flex flex-wrap items-start justify-between gap-2 border-b pb-3 last:border-0 last:pb-0"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <RestoreStatusBadge status={run.status} />
                                <span className="text-sm text-muted-foreground">
                                  {format(new Date(run.startTime), "PPp")}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  by {run.triggeredBy || "unknown"}
                                </span>
                              </div>
                              <p className="text-sm">
                                <RestoreTargetText target={run.target} />
                              </p>
                              {run.errorMessage ? (
                                <p className="break-words text-xs text-destructive">
                                  {run.errorMessage}
                                </p>
                              ) : null}
                              {run.status === "running" ? (
                                <RestoreRunLiveProgress restoreId={run.id} />
                              ) : null}
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setRestoreLogId(run.id)}
                            >
                              View log
                            </Button>
                          </div>
                        ))}
                      </CardContent>
                    </Card>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </QueryState>

      <RestoreLogDialog
        restoreId={restoreLogId}
        onOpenChange={(open) => {
          if (!open) setRestoreLogId(null)
        }}
      />
    </div>
  )
}

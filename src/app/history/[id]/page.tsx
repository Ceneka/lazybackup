"use client"

import { HistoryDownloadButton } from "@/components/history-download-button"
import { HistoryFilesDialog } from "@/components/history-files-dialog"
import { CancelRunButton } from "@/components/history-cancel-button"
import { ArtifactDamageAlert } from "@/components/artifact-damage-badge"
import { HistoryRetryBadge } from "@/components/history-retry-badge"
import { LiveLogPanel } from "@/components/live-log-panel"
import {
  HistoryRestoreButton,
  type HistoryRestoreResult,
} from "@/components/history-restore-button"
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
import { splitBackupLog } from "@/lib/backup/log-format"
import { historyArtifactIsEncrypted } from "@/lib/backup/restore-snapshot"
import {
  canRestoreBackup,
  restoreBlockedReason,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import { copyToClipboard } from "@/lib/clipboard"
import { formatCount, formatDuration } from "@/lib/format/duration"
import { useDeleteHistory, useHistoryDetail } from "@/lib/hooks/useHistory"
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
import { cn, formatBytes } from "@/lib/utils"
import { format } from "date-fns"
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ClockIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  HardDriveIcon,
  HistoryIcon,
  RotateCcwIcon,
  ServerIcon,
  UsersIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react"
import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

function runStatusBadge(status: string) {
  if (status === "running") {
    return (
      <Badge variant="info" className="gap-1">
        <ClockIcon className="h-3 w-3" aria-hidden />
        running
      </Badge>
    )
  }
  if (status === "success") {
    return (
      <Badge variant="success" className="gap-1">
        <CheckCircle2Icon className="h-3 w-3" aria-hidden />
        success
      </Badge>
    )
  }
  if (status === "failed") {
    return (
      <Badge
        variant="destructive"
        className="gap-1 border-transparent bg-red-500/15 text-red-700 ring-1 ring-inset ring-red-500/30 dark:bg-red-400/10 dark:text-red-300 dark:ring-red-400/25"
      >
        <XCircleIcon className="h-3 w-3" aria-hidden />
        failed
      </Badge>
    )
  }
  return <Badge variant="muted">{status}</Badge>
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
    <div className="flex flex-wrap items-center justify-end gap-1">
      {runStatusBadge(status)}
      {mailboxPending ? (
        <Badge variant="warning" className="gap-1">
          <ClockIcon className="h-3 w-3" aria-hidden />
          waiting for bro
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
  const canRestore = eligibility ? canRestoreBackup(eligibility) : false
  const restoreBlockReason = eligibility ? restoreBlockedReason(eligibility) : null

  const restoreSourceType =
    eligibility?.sourceType || query.data?.backupConfig?.sourceType || "path"
  const canBrowseFiles =
    Boolean(query.data) &&
    canRestore &&
    (restoreSourceType === "path" || restoreSourceType === "docker_volume")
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

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" asChild>
          <Link href={backHref} aria-label="Back to history">
            <ArrowLeftIcon className="h-4 w-4" />
            <span className="sr-only">Back to history</span>
          </Link>
        </Button>
        <h1 className="text-3xl font-bold">Backup Details</h1>
        {isRunning ? (
          <div className="ml-auto">
            <CancelRunButton historyId={id} />
          </div>
        ) : null}
      </div>

      <QueryState
        query={query}
        dataLabel="backup history details"
        errorIcon={<HistoryIcon className="h-12 w-12 text-red-500" />}
      >
        {query.data && (
          <div className="space-y-6">
            {query.data.status === "failed" && query.data.errorMessage ? (
              <Alert
                variant={isRetrying ? "default" : "destructive"}
                className={
                  isRetrying
                    ? "border-amber-500/40 bg-amber-500/10"
                    : "border-destructive/40 bg-destructive/5"
                }
              >
                <AlertCircleIcon
                  className={
                    isRetrying
                      ? "text-amber-600 dark:text-amber-400"
                      : undefined
                  }
                  aria-hidden
                />
                <div className="col-start-2 flex flex-wrap items-center justify-between gap-2">
                  <AlertTitle>
                    {query.data.retryState === "recovered"
                      ? "Backup failed — recovered by retry"
                      : isRetrying
                        ? "Backup failed — retrying automatically"
                        : "Backup failed"}
                  </AlertTitle>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={cn(
                      "h-7 px-2 text-xs",
                      isRetrying
                        ? "border-amber-500/40"
                        : "border-destructive/40"
                    )}
                    onClick={() => void handleCopyError()}
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    Copy
                  </Button>
                </div>
                <AlertDescription className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-current/20 bg-background/60 p-3 font-mono text-xs text-foreground">
                  {query.data.errorMessage}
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
                    restoreResult.status === "success" ? "default" : "destructive"
                  }
                  aria-live="polite"
                  className={cn(
                    "border",
                    restoreResult.status === "success"
                      ? "border-emerald-500/40 bg-emerald-500/10"
                      : "border-destructive/40 bg-destructive/5"
                  )}
                >
                  {restoreResult.status === "success" ? (
                    <CheckCircle2Icon
                      className="text-emerald-600 dark:text-emerald-400"
                      aria-hidden
                    />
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
                      className="-mr-2 -mt-1 h-7 px-2"
                      onClick={() => setRestoreResult(null)}
                      aria-label="Dismiss restore result"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <AlertDescription className="space-y-2">
                    <p className="break-words text-foreground">
                      {restoreResult.message}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {format(new Date(restoreResult.at), "PPp")}
                    </p>
                    {restoreResult.log ? (
                      <details open className="text-foreground">
                        <summary className="cursor-pointer text-xs font-medium">
                          Restore output
                        </summary>
                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted p-3 font-mono text-xs">
                          {restoreResult.log}
                        </pre>
                      </details>
                    ) : null}
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}

            <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
              <div className="space-y-6 lg:col-span-2">
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center justify-between">
                      <span>{config?.name || "Unknown Backup"}</span>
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
                            recoveredByHistoryId:
                              query.data.recoveredByHistoryId,
                          }
                        )
                      )}
                    </CardTitle>
                    <CardDescription>
                      {query.data.startTime && (
                        <>Backup from {format(new Date(query.data.startTime), "PPP 'at' p")}</>
                      )}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-1">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <ClockIcon className="w-4 h-4 mr-2" />
                          Started
                        </div>
                        <div>
                          {query.data.startTime ? (
                            <>{format(new Date(query.data.startTime), "PPP 'at' p")}</>
                          ) : (
                            "—"
                          )}
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <ClockIcon className="w-4 h-4 mr-2" />
                          Completed
                        </div>
                        <div>
                          {endMs != null ? (
                            format(new Date(endMs), "PPP 'at' p")
                          ) : isRunning ? (
                            "In progress"
                          ) : (
                            "—"
                          )}
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <ClockIcon className="w-4 h-4 mr-2" />
                          Duration
                        </div>
                        <div>{durationText}</div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <FileIcon className="w-4 h-4 mr-2" />
                          Files
                        </div>
                        <div>
                          {stats?.filesLabel ??
                            (query.data.fileCount != null
                              ? formatCount(query.data.fileCount)
                              : "—")}
                        </div>
                      </div>

                      <div className="space-y-1 col-span-2">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <ServerIcon className="w-4 h-4 mr-2" />
                          Source → Destination
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 break-words">
                          <span>{config ? sourceEndpointName(config) : "—"}</span>
                          {sourcePathText ? (
                            <span className="text-muted-foreground">
                              · {sourcePathText}
                            </span>
                          ) : null}
                          <ArrowRightIcon
                            className="h-3.5 w-3.5 text-muted-foreground"
                            aria-hidden
                          />
                          <span>
                            {config ? destinationEndpointName(config) : "—"}
                          </span>
                          {config?.destinationPath ? (
                            <span className="break-all text-muted-foreground">
                              · {config.destinationPath}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center text-sm text-muted-foreground">
                          <HardDriveIcon className="w-4 h-4 mr-2" />
                          Total Size
                        </div>
                        <div>
                          {stats?.sizeBytes != null
                            ? formatBytes(stats.sizeBytes)
                            : query.data.totalSize != null
                              ? formatBytes(query.data.totalSize)
                              : "—"}
                        </div>
                      </div>

                      {isPeerRun ? (
                        <div className="space-y-2 col-span-2">
                          <div className="flex items-center text-sm text-muted-foreground">
                            <UsersIcon className="w-4 h-4 mr-2" />
                            Destination
                          </div>
                          <DeliveryBadge
                            state={deliveryState}
                            friendName={friendName}
                            error={deliveryError}
                          />
                          {!deliveryState
                            ? statusBadge(query.data.status, undefined, {
                                retryState: query.data.retryState,
                                retryAt: query.data.retryAt,
                                recoveredByHistoryId:
                                  query.data.recoveredByHistoryId,
                              })
                            : null}
                          <p className="text-sm text-muted-foreground">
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
                            <p className="text-sm text-muted-foreground">
                              {query.data.deliveryProgress.delivered} of{" "}
                              {query.data.deliveryProgress.total} files delivered
                            </p>
                          ) : null}
                          <details className="text-xs text-muted-foreground">
                            <summary className="cursor-pointer select-none">
                              Technical details
                            </summary>
                            <div className="mt-1 space-y-1">
                              {peerFolder ? (
                                <p>
                                  Folder:{" "}
                                  <span className="font-mono">{peerFolder}</span>
                                </p>
                              ) : null}
                              {query.data.artifactPath ? (
                                <p className="break-all font-mono">
                                  {query.data.artifactPath}
                                </p>
                              ) : null}
                            </div>
                          </details>
                        </div>
                      ) : query.data.artifactPath ? (
                        <div className="space-y-1 col-span-2">
                          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                            <HardDriveIcon className="w-4 h-4" />
                            Artifact
                            {isEncrypted ? (
                              <>
                                <Badge variant="warning">encrypted (.age)</Badge>
                                <span className="text-xs">
                                  Restore decrypts on this host
                                </span>
                              </>
                            ) : null}
                            {query.data.transferMode ? (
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
                            ) : null}
                          </div>
                          <div className="font-mono text-sm break-all">
                            {query.data.artifactPath}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>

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
                      <Accordion type="single" collapsible>
                        {(() => {
                          const { preBackup, transfer, fileRetention, postBackup, onFailure } =
                            splitBackupLog(query.data.logOutput ?? "")

                          return (
                            <>
                              {preBackup && (
                                <AccordionItem value="pre-backup">
                                  <AccordionTrigger>Pre-Backup Commands</AccordionTrigger>
                                  <AccordionContent>
                                    <div className="bg-blue-50 dark:bg-blue-950/40 p-4 rounded border border-blue-200 dark:border-blue-900 whitespace-pre-wrap font-mono text-sm max-h-96 overflow-y-auto">
                                      {preBackup}
                                    </div>
                                  </AccordionContent>
                                </AccordionItem>
                              )}

                              <AccordionItem value="transfer">
                                <AccordionTrigger>
                                  {preBackup ? "Backup Transfer" : "Command Output"}
                                </AccordionTrigger>
                                <AccordionContent>
                                  <div className="bg-muted p-4 rounded border whitespace-pre-wrap font-mono text-sm max-h-96 overflow-y-auto">
                                    {transfer}
                                  </div>
                                </AccordionContent>
                              </AccordionItem>

                              {fileRetention && (
                                <AccordionItem value="file-retention">
                                  <AccordionTrigger>File Retention</AccordionTrigger>
                                  <AccordionContent>
                                    <div className="bg-amber-50 dark:bg-amber-950/40 p-4 rounded border border-amber-200 dark:border-amber-900 whitespace-pre-wrap font-mono text-sm max-h-96 overflow-y-auto">
                                      {fileRetention}
                                    </div>
                                  </AccordionContent>
                                </AccordionItem>
                              )}

                              {postBackup && (
                                <AccordionItem value="post-backup">
                                  <AccordionTrigger>Post-Backup Commands</AccordionTrigger>
                                  <AccordionContent>
                                    <div className="bg-emerald-50 dark:bg-emerald-950/40 p-4 rounded border border-emerald-200 dark:border-emerald-900 whitespace-pre-wrap font-mono text-sm max-h-96 overflow-y-auto">
                                      {postBackup}
                                    </div>
                                  </AccordionContent>
                                </AccordionItem>
                              )}

                              {onFailure && (
                                <AccordionItem value="on-failure">
                                  <AccordionTrigger>On-Failure Commands</AccordionTrigger>
                                  <AccordionContent>
                                    <div className="bg-rose-50 dark:bg-rose-950/40 p-4 rounded border border-rose-200 dark:border-rose-900 whitespace-pre-wrap font-mono text-sm max-h-96 overflow-y-auto">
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

              <div className="w-full self-start">
                <Card>
                  <CardHeader>
                    <CardTitle>Actions</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <DetailActions>
                      {config?.id && (
                        <DetailActionLink
                          href={`/backups/${config.id}`}
                          variant="secondary"
                          className={canRestore ? undefined : "col-span-2"}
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

                      {canRestore && query.data && (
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

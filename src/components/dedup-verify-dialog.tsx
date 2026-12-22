"use client"

import { LiveLogPanel } from "@/components/live-log-panel"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DetailActionButton } from "@/components/ui/detail-actions"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import {
  damageChunkTotals,
  damagedRunCount,
  describeVerifyKind,
  describeVerifyProgress,
  describeVerifyStatus,
  formatVerifyTrigger,
  isRepairRunResult,
  isRepairableDamage,
  isRestoreTestRunResult,
  issuePlainLabel,
  verifyPayloadOf,
  type BackupVerifySummary,
  type RepairRunResult,
  type VerifyIssue,
  type VerifyProgress,
  type VerifyResultPayload,
  type VerifyRunDetail,
  type VerifyRunKind,
  type VerifyRunStatus,
  type VerifyRunSummary,
} from "@/lib/dedup-verify-view"
import {
  useBackupVerifySummary,
  useCancelDedupVerify,
  useRepairDedupVerify,
  useStartDedupVerify,
  useVerifyRun,
} from "@/lib/hooks/useDedupVerify"
import { cn, formatBytes } from "@/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { format } from "date-fns"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  Loader2Icon,
  RefreshCwIcon,
  ScanSearchIcon,
  UsersIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"

const RUN_STATUS_BADGE = {
  running: "info",
  waiting: "warning",
  ok: "success",
  problems: "destructive",
  failed: "destructive",
  unavailable: "warning",
} as const

function countLabel(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`
}

function formatRunTime(value: string | null | undefined): string {
  if (!value) return "an unknown time"
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return "an unknown time"
  return format(date, "PPp")
}

function LastCheckSummary({ summary }: { summary: BackupVerifySummary }) {
  const lastFinished: VerifyRunSummary | undefined = summary.runs.find(
    (run) => run.status !== "running" && run.status !== "waiting"
  )
  if (!lastFinished) {
    return (
      <p className="text-sm text-muted-foreground">
        {summary.running
          ? "The first check is in progress."
          : "No finished checks yet. Run a quick check first; it reads no pack data."}
      </p>
    )
  }
  return (
    <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium">Last check</span>
        <Badge variant={RUN_STATUS_BADGE[lastFinished.status]}>
          {describeVerifyStatus(lastFinished.status)}
        </Badge>
        <span>{describeVerifyKind(lastFinished.kind, lastFinished.readData)}</span>
        <span className="text-muted-foreground">
          · {formatRunTime(lastFinished.endTime ?? lastFinished.startTime)}
        </span>
      </div>
      <p className="mt-1 break-words text-xs text-muted-foreground">
        Triggered by {formatVerifyTrigger(lastFinished.triggeredBy)}
      </p>
    </div>
  )
}

function IssueSection({
  title,
  issues,
  tone,
}: {
  title: string
  issues: VerifyIssue[]
  tone: "error" | "warning"
}) {
  if (issues.length === 0) return null
  return (
    <div className="min-w-0 space-y-1.5">
      <h4 className="text-sm font-medium">
        {title} ({issues.length})
      </h4>
      <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
        {issues.map((issue, index) => (
          <li
            key={`${issue.code}-${issue.object ?? ""}-${index}`}
            className={cn(
              "rounded-md border p-2 text-sm",
              tone === "error"
                ? "border-destructive/30 bg-destructive/5"
                : "border-amber-500/30 bg-amber-500/5"
            )}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">
                {issuePlainLabel(issue.code)}
              </span>
              {issue.object ? (
                <span className="break-all font-mono text-xs text-muted-foreground">
                  {issue.object}
                </span>
              ) : null}
            </div>
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {issue.message}
            </p>
          </li>
        ))}
      </ul>
    </div>
  )
}

function VerifyResultBody({
  result,
  backupId,
  destinationKind,
  showOutcomeAlert = true,
  showKind = true,
}: {
  result: VerifyResultPayload
  backupId: string
  destinationKind?: string | null
  showOutcomeAlert?: boolean
  showKind?: boolean
}) {
  const isPeer = destinationKind === "peer" || result.destinationKind === "peer"
  const errors = result.issues.filter((issue) => issue.severity === "error")
  const warnings = result.issues.filter((issue) => issue.severity === "warning")
  const damage = result.damage
  const damagedRuns = damagedRunCount(damage)
  const totals = damageChunkTotals(damage)
  return (
    <div className="min-w-0 space-y-3">
      {showOutcomeAlert ? (
        result.ok ? (
          <Alert className="border-emerald-500/40 bg-emerald-500/10">
            <CheckCircle2Icon
              className="text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
            <AlertTitle>Storage looks healthy</AlertTitle>
            <AlertDescription>
              {isPeer
                ? result.readData
                  ? "Your friend checked its own disk: every file exists with the expected size and hash. Restores still verify each archive's own hash."
                  : "Your friend confirmed the backup records, indexes and chunk packs exist with the expected sizes. Run a deep check to have your friend hash every file."
                : result.readData
                  ? "Every pack and chunk passed its integrity check. Restores still verify each archive's own hash."
                  : "Manifests, indexes and chunk locations are consistent. Run a deep check to read every pack."}
            </AlertDescription>
          </Alert>
        ) : (
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden />
            <AlertTitle>
              Found {countLabel(result.errorCount, "problem")}
            </AlertTitle>
            <AlertDescription>
              Affected runs may fail to restore. Repair what can be repaired,
              then run a new backup.
            </AlertDescription>
          </Alert>
        )
      ) : null}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {showKind ? (
          <Badge variant="muted">
            {result.readData ? "Deep check" : "Quick check"}
          </Badge>
        ) : null}
        <span>{countLabel(result.manifests.count, "backup record")}</span>
        <span>·</span>
        <span>{countLabel(result.chunks.live, "live chunk")}</span>
        <span>·</span>
        <span>
          {countLabel(result.packs.count, "pack")} (
          {formatBytes(result.packs.bytes)})
        </span>
        {result.warningCount > 0 ? (
          <>
            <span>·</span>
            <span>{countLabel(result.warningCount, "warning")}</span>
          </>
        ) : null}
      </div>

      {damagedRuns > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-sm">
          <p className="font-medium">
            {countLabel(damagedRuns, "backup run")} damaged
          </p>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">
            {totals.missing > 0 || totals.damaged > 0
              ? `${countLabel(totals.missing, "chunk")} missing, ${countLabel(totals.damaged, "chunk")} damaged. `
              : "Its storage record is missing or unreadable. "}
            <Link
              href={`/history?configId=${backupId}`}
              className="font-medium text-foreground underline underline-offset-2 hover:no-underline"
            >
              View in History
            </Link>
          </p>
          {damage.truncated ? (
            <p className="mt-1 text-xs text-muted-foreground">
              The damaged list is too long and was truncated.
            </p>
          ) : null}
        </div>
      ) : null}

      {result.ignoredHistoryRuns > 0 ? (
        <p className="break-words text-xs text-muted-foreground">
          {countLabel(result.ignoredHistoryRuns, "history run")} pointed outside
          the current destination and were not checked.
        </p>
      ) : null}

      <IssueSection title="Errors" issues={errors} tone="error" />
      <IssueSection title="Warnings" issues={warnings} tone="warning" />
    </div>
  )
}

function RepairResultBody({
  result,
  backupId,
  destinationKind,
}: {
  result: RepairRunResult
  backupId: string
  destinationKind?: string | null
}) {
  const { repair, verify } = result
  return (
    <div className="min-w-0 space-y-3">
      <Alert
        className={cn(
          verify.ok
            ? "border-emerald-500/40 bg-emerald-500/10"
            : "border-amber-500/40 bg-amber-500/10"
        )}
      >
        <WrenchIcon
          className={
            verify.ok
              ? "text-emerald-600 dark:text-emerald-400"
              : "text-amber-600 dark:text-amber-400"
          }
          aria-hidden
        />
        <AlertTitle>
          {verify.ok ? "Repair finished" : "Repair finished — damage remains"}
        </AlertTitle>
        <AlertDescription className="space-y-1">
          <p className="break-words text-foreground">
            {countLabel(repair.retiredPacks.length, "pack")} retired,{" "}
            {countLabel(repair.retiredIndexes.length, "index", "indexes")}{" "}
            retired, {countLabel(repair.salvagedChunks, "healthy chunk")}{" "}
            rescued, {countLabel(repair.lostChunks, "chunk")} lost.
          </p>
          <p className="break-words text-foreground">
            Run a backup now to upload the missing chunks again.
          </p>
        </AlertDescription>
      </Alert>

      {repair.skipped.length > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-sm">
          <p className="font-medium">Some items could not be repaired</p>
          <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
            {repair.skipped.map((item, index) => (
              <li key={`${item.object}-${index}`} className="break-words">
                <span className="break-all font-mono">{item.object}</span>:{" "}
                {item.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <VerifyResultBody
        result={verify}
        backupId={backupId}
        destinationKind={destinationKind}
        showOutcomeAlert={false}
        showKind={false}
      />
    </div>
  )
}

function ActiveRunPanel({
  status,
  kind,
  readData,
  progress,
  phase,
  log,
  cancelling,
  onCancel,
}: {
  status: "running" | "waiting"
  kind: VerifyRunKind
  readData: boolean
  progress?: VerifyProgress | null
  phase?: string | null
  log?: string | null
  cancelling: boolean
  onCancel: () => void
}) {
  const waiting = status === "waiting"
  const kindLabel = describeVerifyKind(kind, readData)
  const progressView = describeVerifyProgress(
    phase ?? progress?.phase ?? null,
    progress
  )
  const percent = progressView.percent
  const progressDetail =
    progress && progress.packsTotal > 0
      ? `${progress.packsDone} of ${progress.packsTotal} ${
          progress.phase === "data" ? "packs" : "indexes"
        }${
          progress.phase === "data"
            ? ` · ${formatBytes(progress.bytesDone)} of ${formatBytes(progress.bytesTotal)}`
            : ""
        }`
      : null

  return (
    <div
      className="min-w-0 space-y-3 rounded-md border p-3"
      data-testid="verify-active-run"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
          {waiting ? (
            <UsersIcon className="h-4 w-4 shrink-0" aria-hidden />
          ) : (
            <Loader2Icon
              className="h-4 w-4 shrink-0 animate-spin"
              aria-hidden
            />
          )}
          <span className="break-words">
            {kindLabel} {waiting ? "waiting" : "in progress"}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onCancel}
          disabled={cancelling}
        >
          {cancelling ? (
            <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <XIcon className="h-3.5 w-3.5" />
          )}
          <span className="ml-1">{cancelling ? "Cancelling…" : "Cancel"}</span>
        </Button>
      </div>

      {waiting ? (
        <p className="break-words text-sm">
          Waiting for your friend&apos;s app to check its disk
        </p>
      ) : (
        <>
          <div className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{progressView.title}</span>
              {progressDetail ? (
                <span className="tabular-nums">{progressDetail}</span>
              ) : percent != null ? (
                <span className="tabular-nums">{percent}%</span>
              ) : null}
            </div>
            {percent != null ? (
              <Progress value={percent} aria-label="Check progress" />
            ) : null}
          </div>
          <LiveLogPanel
            log={log}
            maxHeightClassName="max-h-48"
          />
        </>
      )}

      <p className="text-xs text-muted-foreground">
        Closing this dialog does not stop the check.
      </p>
    </div>
  )
}

function FailedRunBody({ detail }: { detail: VerifyRunDetail }) {
  return (
    <div className="min-w-0 space-y-2">
      <Alert variant="destructive">
        <AlertTriangleIcon aria-hidden />
        <AlertTitle>Check did not finish</AlertTitle>
        <AlertDescription className="break-words">
          {detail.errorMessage || "The check could not be completed."}
        </AlertDescription>
      </Alert>
      {detail.logOutput?.trim() ? (
        <details className="min-w-0 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">Show output</summary>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted p-2 font-mono text-xs text-foreground">
            {detail.logOutput}
          </pre>
        </details>
      ) : null}
    </div>
  )
}

/**
 * "Verify" action tile + dialog: quick/deep integrity checks of a
 * deduplicated backup destination, live progress, cancel and repair.
 */
export function DedupVerifyButton({
  backupId,
  destinationKind,
}: {
  backupId: string
  destinationKind?: string | null
}) {
  const isPeer = destinationKind === "peer"
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [activeVerifyId, setActiveVerifyId] = useState<string | null>(null)
  const [confirmingRepair, setConfirmingRepair] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const confirmRepairRef = useRef<HTMLDivElement | null>(null)

  const summaryQuery = useBackupVerifySummary(backupId, { enabled: open })
  const summary = summaryQuery.data
  const selectedId =
    activeVerifyId ?? summary?.running?.id ?? summary?.runs[0]?.id ?? null
  const detailQuery = useVerifyRun(open ? selectedId : null)
  const detail = detailQuery.data

  const startMutation = useStartDedupVerify(backupId)
  const repairMutation = useRepairDedupVerify(backupId)
  const cancelMutation = useCancelDedupVerify(backupId)

  // When a check finished while the dialog was closed, the history damage
  // flags changed without a live poll; refresh them on open.
  useEffect(() => {
    if (!open) return
    void queryClient.invalidateQueries({ queryKey: ["history"] })
    void queryClient.invalidateQueries({ queryKey: ["status"] })
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
  }, [open, queryClient])

  // The confirmation sits below the result on tall dialogs; bring it into
  // view when it opens so its controls are always reachable.
  useEffect(() => {
    if (!confirmingRepair) return
    const handle = window.requestAnimationFrame(() => {
      confirmRepairRef.current?.scrollIntoView({ block: "center" })
    })
    return () => window.cancelAnimationFrame(handle)
  }, [confirmingRepair])

  const summaryRowStatus = summary?.runs.find((run) => run.id === selectedId)
    ?.status
  const selectedStatus: VerifyRunStatus | undefined =
    detail?.status ??
    (summary?.running?.id === selectedId
      ? summary.running.status
      : summaryRowStatus)
  const isActive = selectedStatus === "running" || selectedStatus === "waiting"
  const hasActiveJob = isActive || Boolean(summary?.running)
  const selectedKind: VerifyRunKind =
    detail?.kind ?? summary?.running?.kind ?? "verify"
  const selectedReadData =
    detail?.readData ?? summary?.running?.readData ?? false

  const resultPayload = verifyPayloadOf(detail?.result)
  const canRepair = Boolean(
    detail &&
      (detail.status === "ok" || detail.status === "problems") &&
      resultPayload &&
      (isRepairableDamage(resultPayload.damage) ||
        resultPayload.issues.some((issue) =>
          issue.code.startsWith("peer-manifest-")
        ))
  )

  const handleOpen = () => {
    setActionError(null)
    setConfirmingRepair(false)
    setActiveVerifyId(null)
    setOpen(true)
  }

  const handleStart = async (readData: boolean) => {
    setActionError(null)
    setConfirmingRepair(false)
    try {
      const id = await startMutation.mutateAsync({ readData })
      setActiveVerifyId(id)
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "Could not start the check"
      )
    }
  }

  const handleRepair = async () => {
    setActionError(null)
    try {
      const id = await repairMutation.mutateAsync()
      setConfirmingRepair(false)
      setActiveVerifyId(id)
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "Could not start repair"
      )
    }
  }

  const handleCancel = async (verifyId: string) => {
    setActionError(null)
    try {
      await cancelMutation.mutateAsync(verifyId)
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "Could not cancel the check"
      )
    }
  }

  return (
    <>
      <DetailActionButton
        type="button"
        variant="secondary"
        onClick={handleOpen}
        disabled={!backupId}
      >
        <ScanSearchIcon />
        Verify
      </DetailActionButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Verify deduplicated storage</DialogTitle>
            <DialogDescription>
              Read-only integrity check of this backup&apos;s stored chunks.
              Closing this dialog does not stop a running check.
            </DialogDescription>
          </DialogHeader>

          <div className="min-w-0 space-y-4">
            {summaryQuery.isError && !summary ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden />
                <AlertTitle>Could not load check status</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p className="break-words">
                    {summaryQuery.error instanceof Error
                      ? summaryQuery.error.message
                      : "Failed to load verification runs"}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void summaryQuery.refetch()}
                  >
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            ) : summaryQuery.isLoading && !summary ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Loader2Icon className="h-4 w-4 animate-spin" />
                Loading check status…
              </div>
            ) : (
              <>
                {summary ? <LastCheckSummary summary={summary} /> : null}

                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="flex min-w-0 flex-col items-start gap-1.5 rounded-md border p-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleStart(false)}
                      disabled={hasActiveJob || startMutation.isPending}
                    >
                      {startMutation.isPending &&
                      startMutation.variables?.readData !== true ? (
                        <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCwIcon className="h-3.5 w-3.5" />
                      )}
                      <span className="ml-1">Quick check</span>
                    </Button>
                    <p className="text-xs text-muted-foreground">
                      {isPeer
                        ? "Checks backup records, indexes and chunk locations. Your friend only confirms each file exists with the expected size."
                        : "Checks manifests, indexes and chunk locations. Reads metadata only."}
                    </p>
                  </div>
                  <div className="flex min-w-0 flex-col items-start gap-1.5 rounded-md border p-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleStart(true)}
                      disabled={hasActiveJob || startMutation.isPending}
                    >
                      {startMutation.isPending &&
                      startMutation.variables?.readData === true ? (
                        <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ScanSearchIcon className="h-3.5 w-3.5" />
                      )}
                      <span className="ml-1">Deep check</span>
                    </Button>
                    <p className="text-xs text-muted-foreground">
                      {isPeer
                        ? "Your friend checks its own disk and hashes every file. No backup data is transferred."
                        : "Reads every pack and checks every chunk. On S3 this can cost traffic."}
                    </p>
                  </div>
                </div>

                {actionError ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon aria-hidden />
                    <AlertTitle>Action failed</AlertTitle>
                    <AlertDescription className="break-words">
                      {actionError}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {selectedId && !detail && detailQuery.isLoading ? (
                  <div className="flex items-center gap-2 rounded-md border p-3 text-sm text-muted-foreground">
                    <Loader2Icon className="h-4 w-4 animate-spin" />
                    Loading check…
                  </div>
                ) : selectedId && detailQuery.isError && !detail ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon aria-hidden />
                    <AlertTitle>Could not load this check</AlertTitle>
                    <AlertDescription className="space-y-2">
                      <p className="break-words">
                        {detailQuery.error instanceof Error
                          ? detailQuery.error.message
                          : "Failed to load the verification run"}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void detailQuery.refetch()}
                      >
                        Try again
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : isActive ? (
                  <ActiveRunPanel
                    status={selectedStatus === "waiting" ? "waiting" : "running"}
                    kind={selectedKind}
                    readData={selectedReadData}
                    progress={detail?.progress ?? summary?.running?.progress}
                    phase={detail?.livePhase ?? summary?.running?.phase}
                    log={detail?.logOutput}
                    cancelling={cancelMutation.isPending}
                    onCancel={() => {
                      if (selectedId) void handleCancel(selectedId)
                    }}
                  />
                ) : detail ? (
                  detail.status === "failed" ? (
                    <FailedRunBody detail={detail} />
                  ) : detail.result && !isRestoreTestRunResult(detail.result) ? (
                    <div className="min-w-0 space-y-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={RUN_STATUS_BADGE[detail.status]}>
                          {describeVerifyStatus(detail.status)}
                        </Badge>
                        <span className="flex items-center gap-1">
                          <ClockIcon className="h-3 w-3" aria-hidden />
                          {formatRunTime(detail.endTime ?? detail.startTime)}
                        </span>
                      </div>
                      {isRepairRunResult(detail.result) ? (
                        <RepairResultBody
                          result={detail.result}
                          backupId={backupId}
                          destinationKind={destinationKind}
                        />
                      ) : (
                        <VerifyResultBody
                          result={detail.result}
                          backupId={backupId}
                          destinationKind={destinationKind}
                        />
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No result details were recorded for this check.
                    </p>
                  )
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No checks yet. A quick check verifies structure without
                    reading pack data.
                  </p>
                )}

                {canRepair && !isActive && detail ? (
                  confirmingRepair ? (
                    <div ref={confirmRepairRef}>
                      <Alert className="border-amber-500/40 bg-amber-500/10">
                        <AlertTriangleIcon
                          className="text-amber-600 dark:text-amber-400"
                          aria-hidden
                        />
                        <AlertTitle>Repair this storage?</AlertTitle>
                        <AlertDescription className="space-y-3">
                          <p className="break-words text-foreground">
                            {isPeer
                              ? "Damaged packs are deleted from your friend's device so the next backup uploads them again. Lost records are sent again from this instance."
                              : "Healthy chunks are kept. Damaged chunks are discarded so the next backup uploads them again."}{" "}
                            Older runs whose data no longer exists in the source
                            stay damaged.
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => setConfirmingRepair(false)}
                              disabled={repairMutation.isPending}
                            >
                              Cancel
                            </Button>
                            <LoadingButton
                              type="button"
                              size="sm"
                              variant="destructive"
                              isLoading={repairMutation.isPending}
                              loadingText="Starting repair…"
                              onClick={() => void handleRepair()}
                            >
                              <WrenchIcon className="h-3.5 w-3.5" />
                              <span className="ml-1">Repair</span>
                            </LoadingButton>
                          </div>
                        </AlertDescription>
                      </Alert>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        onClick={() => {
                          setActionError(null)
                          setConfirmingRepair(true)
                        }}
                        disabled={repairMutation.isPending}
                      >
                        <WrenchIcon className="h-3.5 w-3.5" />
                        <span className="ml-1">Repair</span>
                      </Button>
                      <span className="text-xs text-muted-foreground">
                        Discards damaged chunks so the next backup can upload
                        them again.
                      </span>
                    </div>
                  )
                ) : null}
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

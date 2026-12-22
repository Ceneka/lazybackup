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
import {
  describeVerifyKind,
  describeVerifyStatus,
  formatVerifyTrigger,
  isRestoreTestRunResult,
  type RestoreTestResultPayload,
  type VerifyRunDetail,
  type VerifyRunStatus,
} from "@/lib/dedup-verify-view"
import {
  useBackupRestoreTestSummary,
  useCancelDedupVerify,
  useStartRestoreTest,
  useVerifyRun,
} from "@/lib/hooks/useDedupVerify"
import { useQueryClient } from "@tanstack/react-query"
import { format } from "date-fns"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  Loader2Icon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"
import { useEffect, useState } from "react"

const STATUS_BADGE: Record<VerifyRunStatus, "info" | "warning" | "success" | "destructive"> = {
  running: "info",
  waiting: "warning",
  ok: "success",
  problems: "destructive",
  failed: "destructive",
  unavailable: "warning",
}

function formatRunTime(value: string | null | undefined): string {
  if (!value) return "an unknown time"
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return "an unknown time"
  return format(date, "PPp")
}

function describeDetails(result: RestoreTestResultPayload): string[] {
  const details = result.details ?? {}
  const lines: string[] = []
  if (typeof details.image === "string") lines.push(`Image: ${details.image}`)
  if (typeof details.hostKind === "string") {
    const label = typeof details.hostLabel === "string" ? ` (${details.hostLabel})` : ""
    lines.push(`Docker host: ${details.hostKind}${label}`)
  }
  if (typeof details.tables === "number") {
    lines.push(
      `Tables: ${details.tables}${typeof details.rows === "number" ? ` · rows: ${details.rows}${details.rowsExact === false ? " (estimated)" : ""}` : ""}`
    )
  }
  if (typeof details.files === "number") {
    lines.push(
      `Files: ${details.files}${typeof details.bytes === "number" ? ` · bytes: ${details.bytes}` : ""}${details.extracted === false ? " · checked by reading, not extracted" : ""}`
    )
  }
  if (typeof details.refs === "number") lines.push(`Git refs: ${details.refs}`)
  if (typeof details.sampleFiles === "number" && typeof details.files === "number") {
    lines.push(`Sample read: ${details.sampleFiles} of ${details.files} file(s)`)
  }
  if (typeof details.integrity === "string") lines.push(`Integrity: ${details.integrity}`)
  return lines
}

function ResultBody({ result }: { result: RestoreTestResultPayload }) {
  const details = describeDetails(result)
  if (result.status === "unavailable") {
    return (
      <div className="min-w-0 space-y-2">
        <Alert className="border-amber-500/40 bg-amber-500/10">
          <AlertTriangleIcon className="text-amber-600 dark:text-amber-400" aria-hidden />
          <AlertTitle>Could not run the restore test here</AlertTitle>
          <AlertDescription className="break-words">
            {result.unavailableReason || result.summary}
          </AlertDescription>
        </Alert>
        <p className="text-xs text-muted-foreground">
          This is not a damaged-backup signal. Enable Docker (or pick a source server
          with Docker) to test it.
        </p>
      </div>
    )
  }
  if (result.status === "failed") {
    return (
      <div className="min-w-0 space-y-2">
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            {result.cancelled ? "Restore test cancelled" : "Restore test failed"}
          </AlertTitle>
          <AlertDescription className="break-words">{result.summary}</AlertDescription>
        </Alert>
        {details.length > 0 ? (
          <ul className="space-y-1 text-xs text-muted-foreground">
            {details.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    )
  }
  return (
    <div className="min-w-0 space-y-2">
      <Alert className="border-emerald-500/40 bg-emerald-500/10">
        <CheckCircle2Icon className="text-emerald-600 dark:text-emerald-400" aria-hidden />
        <AlertTitle>Restore test passed</AlertTitle>
        <AlertDescription className="break-words">{result.summary}</AlertDescription>
      </Alert>
      {details.length > 0 ? (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {details.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function ActivePanel({
  detail,
  cancelling,
  onCancel,
}: {
  detail?: VerifyRunDetail | null
  cancelling: boolean
  onCancel: () => void
}) {
  return (
    <div className="min-w-0 space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Loader2Icon className="h-4 w-4 animate-spin" aria-hidden />
          Restore test in progress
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
      <LiveLogPanel log={detail?.logOutput} phase={detail?.livePhase} maxHeightClassName="max-h-60" />
      <p className="text-xs text-muted-foreground">
        Runs in a disposable target; closing this dialog does not stop it.
      </p>
    </div>
  )
}

export function RestoreTestButton({
  backupId,
  intervalDays,
  image,
  disabled,
}: {
  backupId: string
  intervalDays?: number | null
  image?: string | null
  disabled?: boolean
}) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const summaryQuery = useBackupRestoreTestSummary(backupId, { enabled: open })
  const summary = summaryQuery.data
  const selectedId = activeId ?? summary?.running?.id ?? summary?.runs[0]?.id ?? null
  const detailQuery = useVerifyRun(open ? selectedId : null)
  const detail = detailQuery.data
  const startMutation = useStartRestoreTest(backupId)
  const cancelMutation = useCancelDedupVerify(backupId)

  const isActive = Boolean(summary?.running)
  const selectedRow = summary?.runs.find((run) => run.id === selectedId)
  const result =
    detail?.result && isRestoreTestRunResult(detail.result)
      ? detail.result
      : selectedRow?.result && isRestoreTestRunResult(selectedRow.result as never)
        ? (selectedRow.result as RestoreTestResultPayload)
        : null
  const selectedStatus: VerifyRunStatus | undefined =
    detail?.status ?? selectedRow?.status

  useEffect(() => {
    if (!open) return
    void queryClient.invalidateQueries({ queryKey: ["backups"] })
    void queryClient.invalidateQueries({ queryKey: ["status"] })
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
  }, [open, queryClient])

  const handleStart = async () => {
    setActionError(null)
    try {
      const id = await startMutation.mutateAsync({})
      setActiveId(id)
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "Could not start the restore test"
      )
    }
  }

  const handleCancel = async () => {
    if (!selectedId) return
    setActionError(null)
    try {
      await cancelMutation.mutateAsync(selectedId)
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "Could not cancel the restore test"
      )
    }
  }

  return (
    <>
      <DetailActionButton
        type="button"
        variant="secondary"
        onClick={() => setOpen(true)}
        disabled={disabled || !backupId}
      >
        <RefreshCwIcon />
        Restore test
      </DetailActionButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Restore test</DialogTitle>
            <DialogDescription>
              Load the latest successful run into a disposable target and check that it
              actually restores. Never writes to the source, destination, database or
              volume.
            </DialogDescription>
          </DialogHeader>

          <div className="min-w-0 space-y-4">
            <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              {intervalDays && intervalDays > 0 ? (
                <p>
                  Scheduled every {intervalDays} day{intervalDays === 1 ? "" : "s"}.
                </p>
              ) : (
                <p>
                  Not scheduled. Set a restore test interval in Edit to run it
                  automatically.
                </p>
              )}
              {image ? <p className="mt-0.5">Database test image: {image}</p> : null}
            </div>

            {actionError ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden />
                <AlertTitle>Action failed</AlertTitle>
                <AlertDescription className="break-words">{actionError}</AlertDescription>
              </Alert>
            ) : null}

            {summaryQuery.isLoading && !summary ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2Icon className="h-4 w-4 animate-spin" />
                Loading restore tests…
              </div>
            ) : summaryQuery.isError && !summary ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden />
                <AlertTitle>Could not load restore test status</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p className="break-words">
                    {summaryQuery.error instanceof Error
                      ? summaryQuery.error.message
                      : "Failed to load restore test runs"}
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
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <LoadingButton
                    type="button"
                    size="sm"
                    onClick={() => void handleStart()}
                    isLoading={startMutation.isPending}
                    loadingText="Starting…"
                    disabled={isActive}
                  >
                    <RefreshCwIcon className="h-3.5 w-3.5" />
                    <span className="ml-1">Run restore test</span>
                  </LoadingButton>
                  {summary?.lastSuccess ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <ClockIcon className="h-3 w-3" aria-hidden />
                      Last passed {formatRunTime(summary.lastSuccess)}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      No successful restore test yet.
                    </span>
                  )}
                </div>

                {isActive ? (
                  <ActivePanel
                    detail={detail}
                    cancelling={cancelMutation.isPending}
                    onCancel={() => void handleCancel()}
                  />
                ) : result ? (
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {selectedStatus ? (
                        <Badge variant={STATUS_BADGE[selectedStatus]}>
                          {describeVerifyStatus(selectedStatus)}
                        </Badge>
                      ) : null}
                      {detail ? (
                        <>
                          <span>{describeVerifyKind(detail.kind, detail.readData)}</span>
                          <span>· {formatRunTime(detail.endTime ?? detail.startTime)}</span>
                          <span>· triggered by {formatVerifyTrigger(detail.triggeredBy)}</span>
                        </>
                      ) : null}
                    </div>
                    <ResultBody result={result} />
                    {detail?.logOutput?.trim() ? (
                      <details className="min-w-0 text-xs text-muted-foreground">
                        <summary className="cursor-pointer select-none">Show log</summary>
                        <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted p-2 font-mono text-xs text-foreground">
                          {detail.logOutput}
                        </pre>
                      </details>
                    ) : null}
                  </div>
                ) : detail?.status === "failed" ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon aria-hidden />
                    <AlertTitle>Restore test failed</AlertTitle>
                    <AlertDescription className="break-words">
                      {detail.errorMessage || "The restore test could not be completed."}
                    </AlertDescription>
                  </Alert>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No restore test has run yet. Run one now to confirm this backup
                    actually restores.
                  </p>
                )}
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

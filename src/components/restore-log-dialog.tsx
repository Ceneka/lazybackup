"use client"

import { LiveLogPanel } from "@/components/live-log-panel"
import { QueryState } from "@/components/ui/query-state"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useLiveRunLog } from "@/lib/hooks/useLiveRunLog"
import { useCancelRestore, useRestoreRun } from "@/lib/hooks/useRestores"
import type { RestoreRun } from "@/lib/hooks/useRestores"
import { format } from "date-fns"
import { AlertTriangleIcon, RotateCcwIcon } from "lucide-react"
import { RestoreStatusBadge, RestoreTargetText } from "./restore-run-display"

function timeRange(run: RestoreRun): string {
  const start = new Date(run.startTime)
  if (!run.endTime) return format(start, "PPp")
  return `${format(start, "PPp")} → ${format(new Date(run.endTime), "p")}`
}

/** Detail dialog for one stored restore attempt (metadata + capped/live log). */
export function RestoreLogDialog({
  restoreId,
  onOpenChange,
}: {
  restoreId: string | null
  onOpenChange: (open: boolean) => void
}) {
  const query = useRestoreRun(restoreId)
  const live = useLiveRunLog("restore", restoreId)
  const cancelRestore = useCancelRestore()
  const run = query.data
  const isRunning = run?.status === "running"
  const liveLog =
    live.data?.log || (run?.liveLog ? run.logOutput ?? "" : "")
  const livePhase = live.data?.phase || run?.livePhase || null

  return (
    <Dialog open={Boolean(restoreId)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcwIcon className="h-4 w-4" aria-hidden />
            Restore log
          </DialogTitle>
          <DialogDescription>
            One restore attempt, kept so you can check what was written and where.
          </DialogDescription>
        </DialogHeader>

        <QueryState query={query} dataLabel="restore log">
          {run ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <RestoreStatusBadge status={run.status} />
                <span className="text-muted-foreground">{timeRange(run)}</span>
                {isRunning && restoreId ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="ml-auto"
                    disabled={cancelRestore.isPending}
                    onClick={() => cancelRestore.mutate(restoreId)}
                  >
                    {cancelRestore.isPending ? "Cancelling…" : "Cancel restore"}
                  </Button>
                ) : null}
              </div>
              <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-[7rem_1fr]">
                <dt className="text-muted-foreground">Target</dt>
                <dd>
                  <RestoreTargetText target={run.target} />
                </dd>
                <dt className="text-muted-foreground">Triggered by</dt>
                <dd>{run.triggeredBy || "—"}</dd>
              </dl>
              {run.status === "waiting" && run.message ? (
                <p className="rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-300">
                  {run.message}
                </p>
              ) : null}
              {run.errorMessage ? (
                <p className="flex items-start gap-2 rounded border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                  <AlertTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  <span className="break-words">{run.errorMessage}</span>
                </p>
              ) : null}
              {isRunning ? (
                <LiveLogPanel
                  log={liveLog}
                  phase={livePhase || "running"}
                  maxHeightClassName="max-h-[50vh]"
                />
              ) : run.logOutput ? (
                <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded border bg-muted p-3 font-mono text-xs">
                  {run.logOutput}
                </pre>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No output was recorded for this attempt.
                </p>
              )}
            </div>
          ) : null}
        </QueryState>
      </DialogContent>
    </Dialog>
  )
}

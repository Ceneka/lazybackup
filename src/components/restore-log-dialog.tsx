"use client"

import { QueryState } from "@/components/ui/query-state"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useRestoreRun } from "@/lib/hooks/useRestores"
import type { RestoreRun } from "@/lib/hooks/useRestores"
import { cn } from "@/lib/utils"
import { format } from "date-fns"
import { AlertTriangleIcon, RotateCcwIcon } from "lucide-react"
import { RestoreStatusBadge, RestoreTargetText } from "./restore-run-display"

function timeRange(run: RestoreRun): string {
  const start = new Date(run.startTime)
  if (!run.endTime) return format(start, "PPp")
  return `${format(start, "PPp")} → ${format(new Date(run.endTime), "p")}`
}

/** Detail dialog for one stored restore attempt (metadata + capped log). */
export function RestoreLogDialog({
  restoreId,
  onOpenChange,
}: {
  restoreId: string | null
  onOpenChange: (open: boolean) => void
}) {
  const query = useRestoreRun(restoreId)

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
          {query.data ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <RestoreStatusBadge status={query.data.status} />
                <span className="text-muted-foreground">{timeRange(query.data)}</span>
              </div>
              <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-[7rem_1fr]">
                <dt className="text-muted-foreground">Target</dt>
                <dd>
                  <RestoreTargetText target={query.data.target} />
                </dd>
                <dt className="text-muted-foreground">Triggered by</dt>
                <dd>{query.data.triggeredBy || "—"}</dd>
              </dl>
              {query.data.errorMessage ? (
                <p className="flex items-start gap-2 rounded border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                  <AlertTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  <span className="break-words">{query.data.errorMessage}</span>
                </p>
              ) : null}
              {query.data.logOutput ? (
                <pre
                  className={cn(
                    "max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded border bg-muted p-3 font-mono text-xs"
                  )}
                >
                  {query.data.logOutput}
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

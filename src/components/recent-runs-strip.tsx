import {
  describeRecentRuns,
  RECENT_RUN_LABEL,
  RECENT_RUNS_LIMIT,
  type RecentRun,
  type RecentRunOutcome,
} from "@/lib/backup/recent-runs"
import { cn } from "@/lib/utils"
import { format } from "date-fns"
import Link from "next/link"

const OUTCOME_CLASS: Record<RecentRunOutcome, string> = {
  success: "bg-emerald-500",
  warning: "bg-amber-500",
  failed: "bg-red-500",
  damaged: "bg-red-500",
  recovered: "bg-amber-500",
  cancelled: "bg-amber-500",
  running: "animate-pulse bg-sky-500",
  waiting: "bg-sky-500",
}

/**
 * One bar per run, oldest to newest. The bars are mouse shortcuts to each run;
 * keyboard and screen readers get the summary text and the History link of the
 * backup instead of dozens of tab stops per row.
 */
export function RecentRunsStrip({
  runs,
  fill = false,
  className,
}: {
  /** Newest first, as the API returns them. */
  runs: readonly RecentRun[]
  /** Stretch the bars over the whole width instead of keeping them compact. */
  fill?: boolean
  className?: string
}) {
  const ordered = [...runs].slice(0, RECENT_RUNS_LIMIT).reverse()
  const empty = RECENT_RUNS_LIMIT - ordered.length
  const bar = cn("flex px-px", fill ? "min-w-0 flex-1" : "w-1.5")
  return (
    <div className={cn("shrink-0", className)}>
      <span className="sr-only">{describeRecentRuns(runs)}</span>
      <div className="flex h-5 items-stretch" aria-hidden>
        {Array.from({ length: empty }, (_, index) => (
          <span key={index} className={bar}>
            <span className="w-full rounded-full bg-muted" />
          </span>
        ))}
        {ordered.map((run) => (
          <Link
            key={run.id}
            href={`/history/${run.id}`}
            prefetch={false}
            tabIndex={-1}
            title={`${RECENT_RUN_LABEL[run.outcome]} · ${format(new Date(run.startTime), "PPp")}`}
            className={cn(bar, "transition-transform hover:scale-y-125")}
          >
            <span className={cn("w-full rounded-full", OUTCOME_CLASS[run.outcome])} />
          </Link>
        ))}
      </div>
    </div>
  )
}

"use client"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { format } from "date-fns"
import { CheckCircle2Icon, RefreshCwIcon } from "lucide-react"
import Link from "next/link"

export type HistoryRetryState =
  | "pending"
  | "scheduled"
  | "recovered"
  | "exhausted"
  | null
  | undefined

/**
 * Retry lifecycle badge for failed scheduled runs: amber while a retry is
 * pending/scheduled, green link to the successful run once recovered.
 */
export function HistoryRetryBadge({
  retryState,
  retryAt,
  recoveredByHistoryId,
  className,
}: {
  retryState: HistoryRetryState
  retryAt?: string | null
  recoveredByHistoryId?: string | null
  className?: string
}) {
  if (retryState === "pending" || retryState === "scheduled") {
    const at = retryAt ? new Date(retryAt) : null
    const validAt = at && Number.isFinite(at.getTime()) ? at : null
    return (
      <Badge
        variant="warning"
        className={cn("gap-1", className)}
        title={
          validAt
            ? `Automatic retry scheduled at ${format(validAt, "PPpp")}`
            : "Automatic retry is being scheduled"
        }
      >
        <RefreshCwIcon className="h-3 w-3" aria-hidden />
        {validAt ? `Retrying at ${format(validAt, "HH:mm")}` : "Retrying soon"}
      </Badge>
    )
  }

  if (retryState === "recovered") {
    const badge = (
      <Badge variant="success" className={cn("gap-1", className)}>
        <CheckCircle2Icon className="h-3 w-3" aria-hidden />
        Recovered by retry
      </Badge>
    )
    if (!recoveredByHistoryId) return badge
    return (
      <Link
        href={`/history/${recoveredByHistoryId}`}
        className="pointer-events-auto inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        title="Open the successful retry run"
      >
        {badge}
      </Link>
    )
  }

  return null
}

"use client"

import { Badge } from "@/components/ui/badge"
import {
  formatRestoreTarget,
  type RestoreTargetSummary,
} from "@/lib/backup/restore-target-summary"
import { useServers } from "@/lib/hooks/useServers"
import type { RestoreRunStatus } from "@/lib/hooks/useRestores"
import { cn } from "@/lib/utils"
import { CheckCircle2Icon, ClockIcon, XCircleIcon } from "lucide-react"

export function RestoreStatusBadge({
  status,
  className,
}: {
  status: RestoreRunStatus
  className?: string
}) {
  if (status === "running" || status === "waiting") {
    return (
      <Badge variant="info" className={cn("gap-1", className)}>
        <ClockIcon className="h-3 w-3" aria-hidden />
        {status === "waiting" ? "waiting" : "running"}
      </Badge>
    )
  }
  if (status === "success") {
    return (
      <Badge variant="success" className={cn("gap-1", className)}>
        <CheckCircle2Icon className="h-3 w-3" aria-hidden />
        ok
      </Badge>
    )
  }
  return (
    <Badge
      variant="destructive"
      className={cn(
        "gap-1 border-transparent bg-red-500/15 text-red-700 ring-1 ring-inset ring-red-500/30 dark:bg-red-400/10 dark:text-red-300 dark:ring-red-400/25",
        className
      )}
    >
      <XCircleIcon className="h-3 w-3" aria-hidden />
      failed
    </Badge>
  )
}

/** Target label with the configured server's name when we have it. */
export function RestoreTargetText({
  target,
  className,
}: {
  target: RestoreTargetSummary | null
  className?: string
}) {
  const serversQuery = useServers()
  const serverName = target?.serverId
    ? serversQuery.data?.find((server) => server.id === target.serverId)?.name
    : null
  return (
    <span className={cn("break-all", className)}>
      {target ? formatRestoreTarget(target, serverName) : "—"}
    </span>
  )
}

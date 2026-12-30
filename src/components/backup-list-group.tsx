"use client"

import { Badge } from "@/components/ui/badge"
import type { BackupGroup } from "@/lib/backup/backup-groups"
import { cn } from "@/lib/utils"
import { ChevronRightIcon } from "lucide-react"
import { useId, type ReactNode } from "react"

export function BackupListGroup({
  group,
  expanded,
  toggleDisabled = false,
  onToggle,
  children,
}: {
  group: BackupGroup<unknown>
  expanded: boolean
  /** Search/status filtering forces groups open and disables toggling. */
  toggleDisabled?: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const contentId = useId()
  const { summary } = group
  const hasBadges =
    summary.failed > 0 ||
    summary.running > 0 ||
    summary.overdue > 0 ||
    summary.paused > 0

  return (
    <section className="space-y-2">
      <h2>
        <button
          type="button"
          className={cn(
            "flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-1.5 py-1 text-left text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
            toggleDisabled ? "cursor-default" : "hover:bg-accent/60"
          )}
          aria-expanded={expanded}
          aria-controls={contentId}
          disabled={toggleDisabled}
          onClick={onToggle}
          title={
            toggleDisabled
              ? "Clear the search and status filter to collapse groups"
              : undefined
          }
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <ChevronRightIcon
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                expanded && "rotate-90"
              )}
              aria-hidden
            />
            <span className="truncate font-semibold">{group.name}</span>
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
              {group.backups.length}
            </span>
          </span>
          {hasBadges ? (
            <span className="ml-auto flex flex-wrap items-center gap-1">
              {summary.failed > 0 ? (
                <Badge variant="destructive">{summary.failed} failed</Badge>
              ) : null}
              {summary.running > 0 ? (
                <Badge variant="info">{summary.running} running</Badge>
              ) : null}
              {summary.overdue > 0 ? (
                <Badge variant="warning">{summary.overdue} overdue</Badge>
              ) : null}
              {summary.paused > 0 ? (
                <Badge variant="muted">{summary.paused} paused</Badge>
              ) : null}
            </span>
          ) : null}
        </button>
      </h2>
      <div id={contentId} hidden={!expanded}>
        {expanded ? children : null}
      </div>
    </section>
  )
}

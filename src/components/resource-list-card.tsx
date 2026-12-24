"use client"

import { ResourceQuickActionBar } from "@/components/resource-overflow"
import type { OverflowItem } from "@/components/overflow-menu"
import { type LucideIcon } from "lucide-react"
import Link from "next/link"
import type { ReactNode } from "react"

export function ResourceListCard({
  href,
  editHref,
  icon: Icon,
  title,
  hint,
  badges,
  overflow,
  flash,
  children,
}: {
  href: string
  editHref: string
  icon: LucideIcon
  title: string
  /** Tooltip for the whole card, e.g. the full text of truncated lines. */
  hint?: string
  badges?: ReactNode
  overflow: OverflowItem[]
  flash?: "success" | "failed" | null
  children: ReactNode
}) {
  return (
    <div className="group relative z-0 rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5 transition-shadow hover:z-10 hover:shadow-md focus-within:z-10">
      <Link
        href={href}
        className="absolute inset-0 z-0 rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        aria-label={title}
        title={hint}
      />
      {/* Clicks on the content fall through to the card link; only the actions catch them. */}
      <div className="pointer-events-none relative z-10">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center">
            <Icon className="mr-2 size-4 shrink-0 text-muted-foreground" />
            <h3 className="truncate font-semibold" title={title}>
              {title}
            </h3>
          </div>
          <div className="pointer-events-auto -my-1.5 -mr-2 shrink-0">
            <ResourceQuickActionBar
              editHref={editHref}
              editLabel={`Edit ${title}`}
              overflow={overflow}
              flash={flash}
            />
          </div>
        </div>
        {badges ? (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {badges}
          </div>
        ) : null}
        <div className="mt-3 text-sm text-muted-foreground">
          {children}
        </div>
      </div>
    </div>
  )
}

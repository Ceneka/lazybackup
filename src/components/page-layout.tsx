import { cn } from "@/lib/utils"
import type { ReactNode } from "react"

/**
 * Standard page chrome. Padding/width live in AppShell — do not wrap pages
 * in another `container py-*` layout.
 */
export function PageLayout({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return <div className={cn("space-y-6", className)}>{children}</div>
}

export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  // Title and actions share the first row on every width; the description runs
  // full width below them on phones so a button never squeezes it.
  return (
    <div
      className={cn(
        "grid grid-cols-[minmax(9rem,1fr)_auto] items-center gap-x-4 gap-y-1 sm:items-start",
        className
      )}
    >
      <h1 className="min-w-0 text-2xl font-bold tracking-tight">{title}</h1>
      {actions ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:row-span-2">
          {actions}
        </div>
      ) : null}
      {description ? (
        <div className="col-span-full text-sm text-muted-foreground sm:col-span-1 sm:col-start-1">
          {description}
        </div>
      ) : null}
    </div>
  )
}

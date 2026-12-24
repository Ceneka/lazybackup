import { cn } from "@/lib/utils"
import { ArrowLeftIcon } from "lucide-react"
import Link from "next/link"
import type { ReactNode } from "react"

const backButtonClassName =
  "inline-flex size-9 items-center justify-center rounded-md text-sm font-medium ring-offset-background transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"

export function ResourcePageHeader({
  backHref,
  backLabel,
  title,
  description,
}: {
  backHref: string
  backLabel: string
  title: ReactNode
  description?: ReactNode
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-start gap-1.5">
        <Link href={backHref} className={cn(backButtonClassName, "-ml-2 shrink-0")}>
          <ArrowLeftIcon className="h-4 w-4" />
          <span className="sr-only">{backLabel}</span>
        </Link>
        <h1 className="min-w-0 break-words pt-0.5 text-2xl font-bold tracking-tight">
          {title}
        </h1>
      </div>
      {description ? (
        <p className="text-sm sm:pl-8.5 text-muted-foreground">{description}</p>
      ) : null}
    </div>
  )
}

/**
 * Edit / create form chrome: back + title + card.
 * Capped at a readable form width (max-w-4xl) so inputs don't stretch across a 1280px container,
 * while the Backup From → To columns still fit on one line.
 */
export function ResourceEditLayout({
  backHref,
  backLabel,
  title,
  description,
  children,
}: {
  backHref: string
  backLabel: string
  title: ReactNode
  description?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 sm:space-y-6">
      <ResourcePageHeader
        backHref={backHref}
        backLabel={backLabel}
        title={title}
        description={description}
      />
      <div className="rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-6">{children}</div>
    </div>
  )
}

/** Detail chrome: back + title, then Details | Actions, then extra sections. */
export function ResourceDetailLayout({
  backHref,
  backLabel,
  title,
  detailsTitle,
  details,
  actions,
  actionsExtra,
  hideHeader = false,
  children,
}: {
  backHref: string
  backLabel: string
  title: ReactNode
  detailsTitle: string
  details: ReactNode
  actions: ReactNode
  actionsExtra?: ReactNode
  /** Page already renders `ResourcePageHeader` outside its query state. */
  hideHeader?: boolean
  children?: ReactNode
}) {
  return (
    <div className="space-y-4 sm:space-y-6">
      {hideHeader ? null : (
        <ResourcePageHeader backHref={backHref} backLabel={backLabel} title={title} />
      )}
      <div className="grid grid-cols-1 items-start gap-4 sm:gap-6 md:grid-cols-[minmax(0,1fr)_18rem] lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="order-2 min-w-0 rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5 md:order-1">
          <h2 className="mb-3 text-base font-semibold">{detailsTitle}</h2>
          {details}
        </div>
        {/* Actions are the reason to open a detail page — lead on mobile. */}
        <div className="order-1 w-full min-w-0 self-start rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5 md:order-2">
          <h2 className="mb-3 text-base font-semibold">Actions</h2>
          {actions}
          {actionsExtra}
        </div>
      </div>
      {children}
    </div>
  )
}

export function DetailFields({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return <dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4 lg:grid-cols-2", className)}>
      {children}
    </dl>
}

export function DetailField({
  label,
  children,
  mono = false,
  wide = false,
  className,
}: {
  label: string
  children: ReactNode
  /** Monospace + smaller text for URLs, IDs, and long paths. */
  mono?: boolean
  /** Span both columns (long paths, code blocks, nested lists). */
  wide?: boolean
  /** Extra classes for the value line (e.g. `text-base`). */
  className?: string
}) {
  return (
    <div className={cn("min-w-0", wide && "col-span-full")}>
      <dt className="mb-0.5 text-xs font-medium text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "break-words",
          mono ? "break-all font-mono text-[13px]" : "text-sm",
          className
        )}
      >
        {children}
      </dd>
    </div>
  )
}

"use client"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import Link from "next/link"
import type { ComponentProps, ReactNode } from "react"

/**
 * Detail-page actions: 2-column grid of compact icon + label rows, so the panel
 * stays short enough on phones to leave the details in view.
 */
export const detailActionClassName =
  "flex h-auto min-h-11 w-full cursor-pointer items-center justify-start gap-2.5 whitespace-normal rounded-md border border-transparent px-3 py-2 text-left text-sm font-medium leading-tight shadow-none transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0"

export const detailActionPrimaryClassName = cn(
  detailActionClassName,
  "bg-primary text-primary-foreground hover:bg-primary/90"
)

export const detailActionSecondaryClassName = cn(
  detailActionClassName,
  "border-border bg-background hover:bg-accent hover:text-accent-foreground"
)

export const detailActionGhostClassName = cn(
  detailActionClassName,
  "border-border bg-background hover:bg-accent hover:text-accent-foreground"
)

export const detailActionDestructiveClassName = cn(
  detailActionClassName,
  "col-span-2 justify-center bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/15 dark:hover:bg-destructive/25"
)

export function DetailActions({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <div className={cn("grid grid-cols-2 gap-2", className)}>{children}</div>
  )
}

export function DetailActionLink({
  href,
  children,
  className,
  variant = "ghost",
}: {
  href: string
  children: ReactNode
  className?: string
  variant?: "ghost" | "secondary" | "primary"
}) {
  const variantClass =
    variant === "primary"
      ? detailActionPrimaryClassName
      : variant === "secondary"
        ? detailActionSecondaryClassName
        : detailActionGhostClassName

  return (
    <Link href={href} className={cn(variantClass, className)}>
      {children}
    </Link>
  )
}

export function DetailActionButton({
  className,
  variant = "ghost",
  ...props
}: ComponentProps<typeof Button>) {
  const variantClass =
    variant === "default"
      ? detailActionPrimaryClassName
      : variant === "secondary"
        ? detailActionSecondaryClassName
      : variant === "destructive"
          ? detailActionDestructiveClassName
          : detailActionGhostClassName

  return (
    <Button
      variant={variant === "default" ? "default" : variant === "destructive" ? "destructive" : "ghost"}
      className={cn(variantClass, className)}
      {...props}
    />
  )
}

/** Full-width break between tile groups (e.g. before Delete). */
export function DetailActionsDivider() {
  return <div className="col-span-2 my-0.5 border-t" role="separator" />
}

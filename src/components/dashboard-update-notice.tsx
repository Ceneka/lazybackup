"use client"

import { Button } from "@/components/ui/button"
import { useAppVersion } from "@/lib/hooks/useAppVersion"
import { latestFixedVersion, worstAdvisorySeverity } from "@/lib/version/advisories"
import {
  isUpdateNoticeDismissed,
  readDismissedUpdateVersion,
  rememberDismissedUpdateVersion,
} from "@/lib/version/update-dismiss"
import { UPGRADE_COMMAND } from "@/lib/version/upgrade-command"
import { cn } from "@/lib/utils"
import { ArrowRightIcon, InfoIcon, ShieldAlertIcon, XIcon } from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"

/**
 * Slim dashboard notice: a non-dismissible warning when a security advisory
 * affects the running version, otherwise a dismissible "new release" line.
 * Dismissal is stored per latest version, so the next release shows again.
 */
export function DashboardUpdateNotice() {
  const info = useAppVersion().data
  const advisories = info?.advisories ?? []
  const latest = info?.latest ?? null
  const [dismissed, setDismissed] = useState(true)

  useEffect(() => {
    if (!latest) return
    setDismissed(isUpdateNoticeDismissed(readDismissedUpdateVersion(), latest))
  }, [latest])

  if (!info) return null

  if (advisories.length > 0) {
    const severity = worstAdvisorySeverity(advisories)
    const severe = severity === "high" || severity === "critical"
    const fixed = latestFixedVersion(advisories)
    const primary = advisories[0]
    const summary =
      advisories.length > 1
        ? `${primary.summary} (+${advisories.length - 1} more)`
        : primary.summary

    return (
      <div
        role="status"
        className={cn(
          "flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm",
          severe
            ? "border-red-500/40 bg-red-500/10 text-red-900 dark:text-red-200"
            : "border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200"
        )}
      >
        <ShieldAlertIcon
          aria-hidden="true"
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0",
            severe
              ? "text-red-600 dark:text-red-400"
              : "text-amber-600 dark:text-amber-400"
          )}
        />
        <p className="min-w-0 flex-1">
          <span className="font-semibold">Security update:</span> v{info.current} is
          affected by {summary}
          {fixed ? ` — update to v${fixed}` : ""}.
        </p>
        {primary.url ? (
          <a
            href={primary.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:no-underline"
          >
            Read advisory
            <ArrowRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <Link
          href="/settings?tab=about"
          className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-2 hover:no-underline"
        >
          Details
        </Link>
      </div>
    )
  }

  if (
    !info.updateAvailable ||
    !latest ||
    !info.htmlUrl ||
    info.status !== "ok" ||
    dismissed
  ) {
    return null
  }

  const dismiss = () => {
    rememberDismissedUpdateVersion(latest)
    setDismissed(true)
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-sm"
    >
      <InfoIcon
        aria-hidden="true"
        className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400"
      />
      <p className="min-w-0 flex-1">
        LazyBackup v{latest} is available — you&apos;re on v{info.current}.{" "}
        <a
          href={info.htmlUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-sky-800 underline underline-offset-2 hover:no-underline dark:text-sky-300"
        >
          What&apos;s new
          <ArrowRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
        </a>{" "}
        <Link
          href="/settings?tab=about"
          className="font-medium text-sky-800 underline underline-offset-2 hover:no-underline dark:text-sky-300"
        >
          Details
        </Link>
      </p>
      <code className="max-w-full overflow-x-auto rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
        {UPGRADE_COMMAND}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={`Dismiss update notice for v${latest}`}
        onClick={dismiss}
      >
        <XIcon aria-hidden="true" className="h-4 w-4" />
      </Button>
    </div>
  )
}

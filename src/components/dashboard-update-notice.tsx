"use client"

import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { useAppVersion } from "@/lib/hooks/useAppVersion"
import { latestFixedVersion, worstAdvisorySeverity } from "@/lib/version/advisories"
import {
  isUpdateNoticeDismissed,
  readDismissedUpdateVersion,
  rememberDismissedUpdateVersion,
} from "@/lib/version/update-dismiss"
import { UPGRADE_COMMAND } from "@/lib/version/upgrade-command"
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
      <Alert variant={severe ? "destructive" : "warning"} role="status">
        <ShieldAlertIcon aria-hidden="true" />
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <p className="min-w-0 basis-full md:flex-1 md:basis-0">
            <span className="font-semibold">Security update:</span> v{info.current} is
            affected by {summary}
            {fixed ? ` — update to v${fixed}` : ""}.
          </p>
          {primary.url ? (
            <a
              href={primary.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 py-1 font-medium underline underline-offset-2 hover:no-underline"
            >
              Read advisory
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            </a>
          ) : null}
          <Link
            href="/settings?tab=about"
            className="py-1 font-medium underline underline-offset-2 hover:no-underline"
          >
            Details
          </Link>
        </div>
      </Alert>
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
    <Alert variant="info" role="status" className="pr-12">
      <InfoIcon aria-hidden="true" />
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 basis-full md:flex-1 md:basis-0">
          LazyBackup v{latest} is available — you&apos;re on v{info.current}.{" "}
          <a
            href={info.htmlUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mr-1 inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:no-underline"
          >
            What&apos;s new
            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
          </a>{" "}
          <Link
            href="/settings?tab=about"
            className="font-medium underline underline-offset-2 hover:no-underline"
          >
            Details
          </Link>
        </p>
        <code className="max-w-full overflow-x-auto whitespace-nowrap rounded bg-background/60 px-2 py-0.5 text-xs">
          {UPGRADE_COMMAND}
        </code>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute right-1 top-1 text-current/70 hover:text-current"
        aria-label={`Dismiss update notice for v${latest}`}
        onClick={dismiss}
      >
        <XIcon aria-hidden="true" />
      </Button>
    </Alert>
  )
}

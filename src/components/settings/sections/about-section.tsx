"use client"

import { formatDistanceToNow } from "date-fns"
import { useEffect, useState, type ReactNode } from "react"
import {
  AlertCircleIcon,
  ArrowUpCircleIcon,
  CheckCircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { Badge, type BadgeProps } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { LoadingButton } from "@/components/ui/loading-button"
import { copyText } from "@/components/settings/copy-button"
import { APP_DESCRIPTION, APP_NAME, APP_VERSION } from "@/lib/app-version"
import { useAppVersion } from "@/lib/hooks/useAppVersion"
import {
  latestFixedVersion,
  worstAdvisorySeverity,
  type AdvisorySeverity,
  type SecurityAdvisory,
} from "@/lib/version/advisories"
import { UPGRADE_COMMAND } from "@/lib/version/upgrade-command"
import { cn } from "@/lib/utils"

const PROJECT_LINKS = [
  { label: "GitHub", href: "https://github.com/Ceneka/lazybackup" },
  {
    label: "Changelog & releases",
    href: "https://github.com/Ceneka/lazybackup/releases",
  },
  {
    label: "Documentation",
    href: "https://github.com/Ceneka/lazybackup/tree/main/docs",
  },
  { label: "Website", href: "https://lazy.zic.ar" },
  {
    label: "Report an issue",
    href: "https://github.com/Ceneka/lazybackup/issues",
  },
]

function severityVariant(severity: AdvisorySeverity): BadgeProps["variant"] {
  if (severity === "critical" || severity === "high") return "destructive"
  if (severity === "medium") return "warning"
  return "muted"
}

function formatCheckedAt(value: string | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  try {
    return formatDistanceToNow(date, { addSuffix: true })
  } catch {
    return date.toLocaleString()
  }
}

function AdvisoryRow({ advisory }: { advisory: SecurityAdvisory }) {
  return (
    <li className="py-3 text-sm first:pt-1 last:pb-0">
      <div className="flex flex-wrap items-start gap-2">
        <Badge
          variant={severityVariant(advisory.severity)}
          className="shrink-0 capitalize"
        >
          {advisory.severity}
        </Badge>
        <p className="min-w-0 flex-1 break-words font-medium">
          {advisory.summary}
        </p>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Affects {advisory.affected} · fixed in v{advisory.fixed}
      </p>
      {advisory.url ? (
        <a
          href={advisory.url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-flex items-center gap-1 text-xs font-medium underline underline-offset-2 hover:no-underline"
        >
          Read advisory
          <ExternalLinkIcon className="h-3 w-3" aria-hidden />
        </a>
      ) : null}
    </li>
  )
}

export function AboutSection() {
  const versionQuery = useAppVersion()
  const info = versionQuery.data
  const refreshAppVersion = versionQuery.refreshAppVersion

  const current = info?.current ?? APP_VERSION
  const latest = info?.latest ?? null
  const advisories = info?.advisories ?? []
  const severity = worstAdvisorySeverity(advisories)
  const fixedVersion = latestFixedVersion(advisories)
  const hasSecurity = advisories.length > 0
  const severe = severity === "high" || severity === "critical"
  const hasUpdate = Boolean(
    info?.updateAvailable && info.status === "ok" && latest
  )
  const showHowToUpdate = hasUpdate || hasSecurity
  const [checkedLabel, setCheckedLabel] = useState<string | null>(null)

  // Relative time depends on the browser clock; fill it after mount to avoid
  // a server/client hydration mismatch.
  useEffect(() => {
    setCheckedLabel(formatCheckedAt(info?.checkedAt))
  }, [info?.checkedAt])

  let statusLine: ReactNode
  if (!info) {
    statusLine = (
      <span className="flex items-start gap-1.5 text-sm text-muted-foreground">
        <Loader2Icon className="mt-0.5 h-4 w-4 shrink-0 animate-spin" aria-hidden />
        Checking for updates…
      </span>
    )
  } else if (hasSecurity) {
    statusLine = (
      <span
        className={cn(
          "flex items-start gap-1.5 text-sm font-medium",
          severe
            ? "text-red-700 dark:text-red-300"
            : "text-amber-700 dark:text-amber-300"
        )}
      >
        <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        Security update required
        {fixedVersion ? ` — update to v${fixedVersion}` : ""}
      </span>
    )
  } else if (info.status === "disabled") {
    statusLine = (
      <span className="flex items-start gap-1.5 text-sm text-muted-foreground">
        <InfoIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        Update check is disabled (DISABLE_UPDATE_CHECK)
      </span>
    )
  } else if (info.status === "unknown") {
    statusLine = (
      <span className="flex items-start gap-1.5 text-sm text-muted-foreground">
        <AlertCircleIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        {"Couldn't reach GitHub"}
      </span>
    )
  } else if (hasUpdate && latest) {
    statusLine = (
      <span className="flex items-start gap-1.5 text-sm font-medium text-sky-700 dark:text-sky-300">
        <ArrowUpCircleIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        v{latest} is available
      </span>
    )
  } else {
    statusLine = (
      <span className="flex items-start gap-1.5 text-sm font-medium text-emerald-700 dark:text-emerald-300">
        <CheckCircleIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        {"You're up to date"}
      </span>
    )
  }

  return (
    <div className="space-y-6">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Version</CardTitle>
          <CardDescription>{APP_DESCRIPTION}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">{APP_NAME}</p>
            <p className="mt-0.5 font-mono text-2xl font-semibold tracking-tight">
              v{current}
            </p>
          </div>

          <div className="space-y-1">
            {statusLine}
            {checkedLabel ? (
              <p className="text-xs text-muted-foreground">
                Last checked {checkedLabel}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <LoadingButton
              type="button"
              variant="outline"
              size="sm"
              onClick={() => refreshAppVersion.mutate()}
              isLoading={refreshAppVersion.isPending}
              loadingText="Checking…"
            >
              <RefreshCwIcon className="h-4 w-4" aria-hidden />
              Check now
            </LoadingButton>
            {hasUpdate && info?.htmlUrl ? (
              <Button asChild variant="outline" size="sm">
                <a
                  href={info.htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Release notes
                  <ExternalLinkIcon className="h-3.5 w-3.5" aria-hidden />
                </a>
              </Button>
            ) : null}
          </div>

          {showHowToUpdate ? (
            <div className="space-y-2 border-t pt-4">
              <p className="text-sm font-medium">How to update</p>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <code className="flex h-9 min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap rounded-md bg-muted px-3 font-mono text-xs md:h-8">
                  {UPGRADE_COMMAND}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full shrink-0 sm:w-auto"
                  onClick={() =>
                    void copyText(UPGRADE_COMMAND, "Upgrade command")
                  }
                >
                  <CopyIcon className="h-4 w-4" aria-hidden />
                  Copy
                </Button>
              </div>
            </div>
          ) : null}

          {advisories.length > 0 ? (
            <div className="space-y-2 border-t pt-4">
              <p className="text-sm font-medium">Security advisories</p>
              <ul className="divide-y">
                {advisories.map((advisory) => (
                  <AdvisoryRow key={advisory.id} advisory={advisory} />
                ))}
              </ul>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="w-full">
        <CardHeader>
          <CardTitle>Links</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="-my-2.5 divide-y">
            {PROJECT_LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-11 items-center justify-between gap-3 text-sm font-medium transition-colors hover:text-primary"
              >
                <span className="min-w-0 truncate">{link.label}</span>
                <ExternalLinkIcon
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              </a>
            ))}
          </div>
          <p className="border-t pt-4 text-xs text-muted-foreground">
            MIT licensed. Provided &ldquo;as is&rdquo;, without warranty of any kind.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}

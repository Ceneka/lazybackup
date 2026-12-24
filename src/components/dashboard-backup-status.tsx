"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { localDayRange } from "@/lib/backup/local-date"
import { successRate as calcSuccessRate } from "@/lib/backup/success-rate"
import { formatInTimezone } from "@/lib/cron/format"
import type { DashboardDaily, DashboardLastSuccess } from "@/lib/hooks/useDashboard"
import { cn } from "@/lib/utils"
import { format, formatDistanceToNow } from "date-fns"
import { AlertTriangleIcon, CheckCircleIcon, PlayIcon, XCircleIcon } from "lucide-react"
import Link from "next/link"
import { useState } from "react"

function historyHref(day: string | null, status?: "running" | "success" | "failed") {
  const params = new URLSearchParams()
  if (day) params.set("day", day)
  if (status) params.set("status", status)
  const qs = params.toString()
  return qs ? `/history?${qs}` : "/history"
}

function formatDay(dateKey: string, pattern: string) {
  const range = localDayRange(dateKey)
  return range ? format(range.start, pattern) : dateKey
}

function DayChart({
  daily,
  selectedDate,
  hoveredDate,
  onSelect,
  onHover,
}: {
  daily: DashboardDaily[]
  selectedDate: string | null
  hoveredDate: string | null
  onSelect: (date: string) => void
  onHover: (date: string | null) => void
}) {
  const max = Math.max(1, ...daily.map((d) => d.total))
  const hasAny = daily.some((d) => d.total > 0)
  const tip = hoveredDate ? daily.find((d) => d.date === hoveredDate) : null

  if (!hasAny) {
    return (
      <div className="flex h-28 items-center justify-center rounded-lg bg-muted/20">
        <p className="text-sm text-muted-foreground">No backup runs in the last 30 days</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <div
        role="group"
        aria-label="Daily backup runs"
        className="flex h-28 gap-px sm:h-36"
        onMouseLeave={() => onHover(null)}
      >
        {daily.map((day) => {
          const isSelected = selectedDate === day.date
          return (
            <button
              key={day.date}
              type="button"
              aria-pressed={isSelected}
              aria-label={`${formatDay(day.date, "MMMM d, yyyy")}: ${day.success} ok, ${day.failed} failed, ${day.running} running`}
              onClick={() => onSelect(day.date)}
              onMouseEnter={() => onHover(day.date)}
              onFocus={() => onHover(day.date)}
              onBlur={() => onHover(null)}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer touch-manipulation flex-col items-center justify-end rounded-sm outline-none transition-colors",
                "hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/60",
                isSelected && "bg-muted"
              )}
            >
              <div
                aria-hidden="true"
                className={cn(
                  "flex w-full max-w-2 flex-col overflow-hidden rounded-t-sm sm:max-w-2.5",
                  selectedDate && !isSelected && "opacity-40"
                )}
                style={{
                  height: day.total === 0 ? 3 : `max(10px, ${(day.total / max) * 100}%)`,
                }}
              >
                {day.failed > 0 && (
                  <div className="w-full bg-red-500" style={{ flex: day.failed }} />
                )}
                {day.running > 0 && (
                  <div className="w-full bg-sky-500" style={{ flex: day.running }} />
                )}
                {day.success > 0 && (
                  <div className="w-full bg-emerald-500" style={{ flex: day.success }} />
                )}
                {day.total === 0 && <div className="w-full flex-1 bg-muted-foreground/25" />}
              </div>
            </button>
          )
        })}
      </div>
      <div className="flex justify-between gap-2 whitespace-nowrap text-xs text-muted-foreground">
        <span>{formatDay(daily[0]?.date ?? "", "MMM d")}</span>
        {tip ? (
          <span className="min-w-0 truncate font-medium text-foreground">
            {formatDay(tip.date, "MMM d")} ·{" "}
            {tip.total === 0
              ? "No runs"
              : `${tip.success} ok · ${tip.failed} failed${tip.running > 0 ? ` · ${tip.running} running` : ""}`}
          </span>
        ) : (
          <span className="min-w-0 truncate">
            {selectedDate ? "Select it again to show all days" : "Select a day to filter"}
          </span>
        )}
        <span>{formatDay(daily[daily.length - 1]?.date ?? "", "MMM d")}</span>
      </div>
    </div>
  )
}

export function DashboardBackupStatus({
  days,
  totalRuns,
  successRate,
  statusCounts,
  daily,
  lastSuccess,
  overdue,
  timeZone,
}: {
  days: number
  totalRuns: number
  successRate: number
  statusCounts: { running: number; success: number; failed: number }
  daily: DashboardDaily[]
  lastSuccess: DashboardLastSuccess | null
  overdue: { id: string; name: string }[] | null
  timeZone: string
}) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)

  const selected = daily.find((d) => d.date === selectedDate) ?? null
  const view = selected
    ? {
        running: selected.running,
        success: selected.success,
        failed: selected.failed,
        total: selected.total,
        finished: selected.success + selected.failed,
        rate:
          selected.success + selected.failed === 0
            ? null
            : calcSuccessRate(selected.success, selected.success + selected.failed),
      }
    : {
        running: statusCounts.running,
        success: statusCounts.success,
        failed: statusCounts.failed,
        total: totalRuns,
        finished: statusCounts.success + statusCounts.failed,
        rate: statusCounts.success + statusCounts.failed === 0 ? null : successRate,
      }

  const rateTone =
    view.failed === 0
      ? "text-emerald-700 dark:text-emerald-400"
      : view.rate === 0
        ? "text-destructive"
        : "text-amber-700 dark:text-amber-400"
  const toggleDay = (date: string) => {
    setSelectedDate((prev) => (prev === date ? null : date))
  }

  return (
    <Card className="lg:col-span-3">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">Backup status</h2>
          <Badge
            variant={
              overdue ? (overdue.length > 0 ? "warning" : "success") : "muted"
            }
          >
            {overdue
              ? overdue.length > 0
                ? `Overdue: ${overdue.length}`
                : "On schedule"
              : "Checking schedules…"}
          </Badge>
        </CardTitle>
        <CardDescription>
          {selected ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>
                {view.total} run{view.total === 1 ? "" : "s"} on{" "}
                {formatDay(selected.date, "EEE, MMM d")}
              </span>
              <button
                type="button"
                onClick={() => setSelectedDate(null)}
                className="text-blue-700 hover:underline dark:text-blue-400"
              >
                Show last {days} days
              </button>
            </span>
          ) : (
            <>
              {totalRuns} run{totalRuns === 1 ? "" : "s"} in the last {days} days
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {overdue && overdue.length > 0 ? (
          <Alert variant="warning" role="status">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertTitle>Needs attention</AlertTitle>
            <AlertDescription>
              <ul>
                {overdue.slice(0, 3).map((item) => (
                  <li key={item.id}>
                    <Link
                      href={`/backups/${item.id}`}
                      className="inline-block py-0.5 underline underline-offset-2 hover:no-underline"
                    >
                      {item.name}
                    </Link>
                  </li>
                ))}
              </ul>
              {overdue.length > 3 ? (
                <Link
                  href="/backups"
                  className="inline-block py-0.5 underline underline-offset-2 hover:no-underline"
                >
                  +{overdue.length - 3} more overdue
                </Link>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            {view.rate == null ? (
              <>
                <div className="text-4xl font-bold tracking-tight text-muted-foreground">—</div>
                <div className="text-xs text-muted-foreground sm:text-sm">
                  {selected ? "No finished runs this day" : "No finished runs yet"}
                </div>
              </>
            ) : (
              <>
                <div className={cn("text-4xl font-bold tracking-tight", rateTone)}>
                  {view.rate}%
                </div>
                <div className="text-xs text-muted-foreground sm:text-sm">
                  Success rate of finished runs
                </div>
              </>
            )}
          </div>
          <div className="-mr-1.5 flex shrink-0 items-center text-sm tabular-nums sm:gap-2">
            <Link
              href={historyHref(selectedDate, "running")}
              className="flex h-9 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-accent"
              title={selected ? "Running this day" : "View running backups"}
            >
              <PlayIcon aria-hidden="true" className="size-4 text-sky-600 dark:text-sky-400" />
              <span className="font-medium text-sky-700 dark:text-sky-400">
                {view.running}
              </span>
            </Link>
            <Link
              href={historyHref(selectedDate, "success")}
              className="flex h-9 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-accent"
              title={selected ? "Successful this day" : "View successful backups"}
            >
              <CheckCircleIcon aria-hidden="true" className="size-4 text-emerald-600 dark:text-emerald-400" />
              <span className="font-medium text-emerald-700 dark:text-emerald-400">
                {view.success}
              </span>
            </Link>
            <Link
              href={historyHref(selectedDate, "failed")}
              className="flex h-9 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-accent"
              title={selected ? "Failed this day" : "View failed backups"}
            >
              <XCircleIcon aria-hidden="true" className="size-4 text-red-600 dark:text-red-400" />
              <span className="font-medium text-destructive">{view.failed}</span>
            </Link>
          </div>
        </div>
        <DayChart
          daily={daily}
          selectedDate={selectedDate}
          hoveredDate={hoveredDate}
          onSelect={toggleDay}
          onHover={setHoveredDate}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
          <p className="min-w-0 break-words">
            <span className="text-muted-foreground">Last success:</span>{" "}
            {lastSuccess ? (
              <span
                className="font-medium"
                title={formatInTimezone(new Date(lastSuccess.startTime), timeZone)}
              >
                {lastSuccess.configName} ·{" "}
                {formatDistanceToNow(new Date(lastSuccess.startTime), { addSuffix: true })}
              </span>
            ) : (
              <span className="font-medium text-muted-foreground">Never</span>
            )}
          </p>
          <Link
            href={historyHref(selectedDate)}
            className="py-1 text-blue-700 hover:underline dark:text-blue-400"
          >
            {selected
              ? `View ${formatDay(selected.date, "MMM d")} in history`
              : "View all history"}
          </Link>
        </div>
      </CardContent>
    </Card>
  )
}

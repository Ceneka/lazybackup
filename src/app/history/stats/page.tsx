"use client"

import { DetailField, DetailFields } from "@/components/resource-detail-layout"
import { Button } from "@/components/ui/button"
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle
} from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { QueryState } from "@/components/ui/query-state"
import { successRate as calcSuccessRate } from "@/lib/backup/success-rate"
import { formatCount, formatDuration } from "@/lib/format/duration"
import { useHistoryStats } from "@/lib/hooks/useHistory"
import { cn, formatBytes } from "@/lib/utils"
import { format } from "date-fns"
import {
    ArrowLeftIcon,
    CheckCircleIcon,
    HistoryIcon,
    PlayIcon,
    XCircleIcon
} from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"

type ChartPoint = {
  id: string
  status: string
  startTime: string
  endTime?: string | null
}

export default function HistoryStatsPage() {
  const router = useRouter()
  const query = useHistoryStats()

  const statusCounts = query.data?.statusCounts ?? {}
  const successCount = Number(statusCounts.success || 0)
  const failedCount = Number(statusCounts.failed || 0)
  const runningCount = Number(statusCounts.running || 0)
  const finishedCount = successCount + failedCount
  const rate =
    finishedCount > 0 ? calcSuccessRate(successCount, finishedCount) : null
  const totalBackups = Number(query.data?.totalBackups || 0)
  const avgSize = Number(query.data?.avgSize || 0)
  const chart: ChartPoint[] = Array.isArray(query.data?.chartHistory)
    ? (query.data.chartHistory as ChartPoint[])
    : []

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          onClick={() => router.push("/history")}
          aria-label="Back to history"
        >
          <ArrowLeftIcon className="h-4 w-4" />
          <span className="sr-only">Back to history</span>
        </Button>
        <h1 className="text-2xl font-bold tracking-tight">Backup Statistics</h1>
      </div>

      <QueryState
        query={query}
        dataLabel="statistics"
        errorIcon={<HistoryIcon className="size-8 text-destructive" />}
      >
        {query.data && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
              <Card className="gap-1 sm:gap-2">
                <CardHeader>
                  <CardTitle className="text-sm font-medium text-muted-foreground">
                    Total Backups
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold tabular-nums">{formatCount(totalBackups)}</div>
                </CardContent>
              </Card>

              <Card className="gap-1 sm:gap-2">
                <CardHeader>
                  <CardTitle className="text-sm font-medium text-muted-foreground">
                    Success Rate
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  {rate == null ? (
                    <>
                      <div className="text-2xl font-bold tabular-nums text-muted-foreground">—</div>
                      <p className="text-sm text-muted-foreground">
                        No finished runs yet
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="text-2xl font-bold tabular-nums">{rate}%</div>
                      <Progress value={rate} className="h-2" />
                      <p className="text-xs text-muted-foreground">
                        {formatCount(successCount)} of {formatCount(finishedCount)} finished runs
                        {runningCount > 0
                          ? ` · ${formatCount(runningCount)} running excluded`
                          : ""}
                      </p>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card className="gap-1 sm:gap-2">
                <CardHeader>
                  <CardTitle className="text-sm font-medium text-muted-foreground">
                    Avg. Backup Size
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold tabular-nums">
                    {totalBackups > 0 && avgSize > 0 ? formatBytes(avgSize) : "—"}
                  </div>
                </CardContent>
              </Card>

              <Card className="gap-1 sm:gap-2">
                <CardHeader>
                  <CardTitle className="text-sm font-medium text-muted-foreground">
                    Backup Status
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-1 text-sm">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <CheckCircleIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
                      <span>Success</span>
                    </div>
                    <span className="font-medium tabular-nums">{formatCount(successCount)}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <PlayIcon className="size-4 text-sky-600 dark:text-sky-400" />
                      <span>Running</span>
                    </div>
                    <span className="font-medium tabular-nums">{formatCount(runningCount)}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <XCircleIcon className="size-4 text-red-600 dark:text-red-400" />
                      <span>Failed</span>
                    </div>
                    <span className="font-medium tabular-nums">{formatCount(failedCount)}</span>
                  </div>
                </CardContent>
              </Card>
            </div>

            {chart.length > 0 ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Recent Runs</CardTitle>
                  <CardDescription>
                    Last {chart.length} runs, oldest to newest. Each bar links to
                    the run and is labelled with its exact time and status.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <ol
                    className="flex flex-wrap items-end gap-1 sm:gap-1.5"
                    aria-label="Recent backup outcomes, oldest to newest"
                  >
                    {chart.map((point) => {
                      const label =
                        point.status === "success"
                          ? "success"
                          : point.status === "failed"
                            ? "failed"
                            : "running"
                      return (
                        <li key={point.id}>
                          <Link
                            href={`/history/${point.id}`}
                            title={`${format(new Date(point.startTime), "PPpp")} — ${label}`}
                            className={cn(
                              "flex h-9 w-7 items-center justify-center rounded-sm text-xs font-semibold focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                              point.status === "success"
                                ? "bg-emerald-600 text-white"
                                : point.status === "failed"
                                  ? "bg-red-600 text-white"
                                  : "bg-sky-600 text-white"
                            )}
                          >
                            <span className="sr-only">
                              {format(new Date(point.startTime), "PPpp")}: {label}
                            </span>
                            <span aria-hidden>
                              {point.status === "success"
                                ? "✓"
                                : point.status === "failed"
                                  ? "✕"
                                  : "…"}
                            </span>
                          </Link>
                        </li>
                      )
                    })}
                  </ol>
                  <div className="mt-3 flex flex-wrap gap-3 text-xs text-muted-foreground">
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-emerald-600" aria-hidden />
                      Success
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-red-600" aria-hidden />
                      Failed
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-sky-600" aria-hidden />
                      Running
                    </span>
                  </div>
                </CardContent>
              </Card>
            ) : null}

            {query.data?.recentBackup && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Most Recent Successful Backup</CardTitle>
                  <CardDescription>
                    {query.data.recentBackup.endTime && (
                      <>Completed on {format(new Date(query.data.recentBackup.endTime), "PPP 'at' p")}</>
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <DetailFields className="grid-cols-2 lg:grid-cols-4">
                    <DetailField label="Backup Configuration">
                      <Link
                        href={`/backups/${query.data.recentBackup.configId}`}
                        className="font-medium text-blue-700 hover:underline dark:text-blue-400"
                      >
                        {query.data.recentBackup.configName}
                      </Link>
                    </DetailField>
                    <DetailField label="Window">
                      {query.data.recentBackup.startTime && query.data.recentBackup.endTime ? (
                        <>
                          {format(new Date(query.data.recentBackup.startTime), "p")} –{" "}
                          {format(new Date(query.data.recentBackup.endTime), "p")}
                          <div className="text-xs text-muted-foreground">
                            {formatDuration(
                              new Date(query.data.recentBackup.endTime).getTime() -
                                new Date(query.data.recentBackup.startTime).getTime()
                            )}
                          </div>
                        </>
                      ) : (
                        "—"
                      )}
                    </DetailField>
                    <DetailField label="Files">
                      {query.data.recentBackup.fileCount != null
                        ? formatCount(query.data.recentBackup.fileCount)
                        : "—"}
                    </DetailField>
                    <DetailField label="Size">
                      {query.data.recentBackup.totalSize != null
                        ? formatBytes(query.data.recentBackup.totalSize)
                        : "—"}
                    </DetailField>
                  </DetailFields>

                  <div className="mt-4">
                    <Button
                      size="sm"
                      onClick={() => router.push(`/history/${query.data.recentBackup.id}`)}
                      variant="outline"
                    >
                      View Details
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
          </>
        )}
      </QueryState>
    </div>
  )
}

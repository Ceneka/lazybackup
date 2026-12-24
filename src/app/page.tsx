"use client"

import { BackupRecipesEmpty } from "@/components/backup-recipes-empty"
import { DashboardBackupStatus } from "@/components/dashboard-backup-status"
import { DashboardFriendStorage } from "@/components/dashboard-friend-storage"
import { DashboardQuickActions } from "@/components/dashboard-quick-actions"
import { DashboardUpdateNotice } from "@/components/dashboard-update-notice"
import { DeliveryBadge } from "@/components/peer/delivery-badge"
import { PageHeader, PageLayout } from "@/components/page-layout"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { LoadingButton } from "@/components/ui/loading-button"
import { QueryState } from "@/components/ui/query-state"
import { deriveDeliveryState } from "@/lib/backup/delivery-state"
import { formatInTimezone } from "@/lib/cron/format"
import {
  useDashboard,
  useDashboardStorage,
  type DashboardLastFailure,
} from "@/lib/hooks/useDashboard"
import { usePeers } from "@/lib/hooks/usePeers"
import { useStatus } from "@/lib/hooks/useStatus"
import { peerIdFromArtifactPath, resolveFriendName } from "@/lib/peer/friend-copy"
import { cn, formatBytes } from "@/lib/utils"
import { formatDistanceToNow } from "date-fns"
import {
  AlertTriangleIcon,
  CalendarClockIcon,
  CloudIcon,
  FolderIcon,
  GitBranchIcon,
  HardDriveIcon,
  HistoryIcon,
  PlayIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldIcon,
  XCircleIcon,
} from "lucide-react"
import Link from "next/link"

const SHORT_TIME: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
}

const activityRowClassName =
  "-mx-2 block min-w-0 px-2 py-2.5 text-sm transition-colors hover:bg-accent"

const inventoryLinkClassName =
  "inline-flex min-h-9 items-center gap-1 whitespace-nowrap hover:text-foreground sm:min-h-0 sm:py-1"

function DashboardStatusChip() {
  const status = useStatus()
  const overall = status.data?.summary.overall
  if (!overall) return null

  const label =
    overall === "ok" ? "OK" : overall === "warn" ? "Attention" : "Critical"
  const Icon =
    overall === "ok" ? ShieldCheckIcon : overall === "warn" ? ShieldIcon : ShieldAlertIcon

  return (
    <Link
      href="/status"
      className="inline-flex min-h-9 items-center rounded-full transition-opacity hover:opacity-80"
      title={status.data?.summary.headline}
    >
      <Badge
        variant={overall === "ok" ? "success" : overall === "warn" ? "warning" : "destructive"}
        className="gap-1"
      >
        <Icon aria-hidden="true" className="size-3.5" />
        {label}
      </Badge>
    </Link>
  )
}

function LastFailureCard({
  failure,
  timeZone,
}: {
  failure: DashboardLastFailure
  timeZone: string
}) {
  return (
    <Link
      href={`/history/${failure.id}`}
      className="flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/5 p-4 transition-colors hover:bg-red-500/10 sm:px-5"
    >
      <XCircleIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400"
      />
      <div className="min-w-0 flex-1 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <p className="font-medium text-destructive">
            Last failure ·{" "}
            {formatDistanceToNow(new Date(failure.startTime), { addSuffix: true })}
          </p>
          <span
            className={cn(
              "text-xs text-muted-foreground",
              failure.successesSince === 0 && "max-sm:hidden"
            )}
            title={formatInTimezone(new Date(failure.startTime), timeZone)}
          >
            {failure.successesSince > 0
              ? `${failure.successesSince} success${failure.successesSince === 1 ? "" : "es"} since`
              : formatInTimezone(new Date(failure.startTime), timeZone)}
          </span>
        </div>
        <p className="truncate font-medium">{failure.configName}</p>
        {failure.errorSnippet ? (
          <p className="mt-0.5 line-clamp-2 break-words text-muted-foreground">
            {failure.errorSnippet}
          </p>
        ) : null}
      </div>
    </Link>
  )
}

function DashboardStorageCard({
  avgBackupBytes,
  timeZone,
}: {
  avgBackupBytes: number
  timeZone: string
}) {
  const query = useDashboardStorage()
  const storage = query.data

  return (
    <Card className="lg:col-span-2">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2">
          <HardDriveIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Storage</h2>
        </CardTitle>
        <CardDescription className="truncate" title={storage?.path}>
          {storage?.path ?? "Local backup storage"}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!storage ? (
          query.isError ? (
            <p className="text-sm text-muted-foreground">
              Could not read backup storage.{" "}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-foreground"
                onClick={() => void query.refetch()}
              >
                Retry
              </button>
            </p>
          ) : (
            <div className="animate-pulse space-y-4" aria-label="Calculating storage usage">
              <div className="h-9 w-1/3 rounded bg-muted" />
              <div className="grid grid-cols-2 gap-3">
                {[...Array(4)].map((_, i) => (
                  <div key={i} className="h-16 rounded-md bg-muted" />
                ))}
              </div>
            </div>
          )
        ) : !storage.exists ? (
          <p className="text-sm text-muted-foreground">
            Backup storage path not found yet. It is created when the first backup runs.
          </p>
        ) : (
          <>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold tracking-tight">{storage.totalSize}</span>
              <span className="text-sm text-muted-foreground">Total on disk</span>
            </div>
            {storage.disk && storage.disk.totalBytes > 0 ? (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground">
                  <span>
                    {storage.disk.free} free of {storage.disk.total}
                  </span>
                  <span>{Math.max(0, Math.round(100 - storage.disk.usedPercent))}% free</span>
                </div>
                <div
                  className="h-2 overflow-hidden rounded-full bg-muted"
                  role="img"
                  aria-label={`${storage.disk.free} free of ${storage.disk.total}`}
                >
                  <div
                    className="h-2 rounded-full bg-primary"
                    style={{ width: `${Math.min(100, Math.max(0, storage.disk.usedPercent))}%` }}
                  />
                </div>
              </div>
            ) : null}
            <dl className="divide-y text-sm">
              {[
                ["Files", storage.fileCount],
                ["Folders", storage.directoryCount],
                ["Top-level entries", storage.topLevelEntries],
                ["Avg success size", formatBytes(avgBackupBytes)],
              ].map(([label, value]) => (
                <div key={label} className="flex items-baseline justify-between gap-3 py-2">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {storage.latest && (
              <p className="text-xs text-muted-foreground">
                Newest file: {storage.latest.name} ({storage.latest.size},{" "}
                {formatInTimezone(new Date(storage.latest.mtime), timeZone)})
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

export default function Dashboard() {
  const query = useDashboard(30)
  const peersQuery = usePeers()
  const peers = peersQuery.data?.peers || []
  const status = useStatus()
  const data = query.data
  const overdue = status.data?.backups.overdueSchedules ?? null
  const runHref = data?.backupList[0] ? `/backups/${data.backupList[0].id}` : "/backups"

  return (
    <PageLayout className="space-y-4 sm:space-y-6">
      <PageHeader
        title="Dashboard"
        description={
          <div className="flex flex-col gap-x-4 lg:flex-row lg:items-center">
            <span>Last 30 days overview</span>
            <div className="flex flex-wrap items-center gap-x-3 text-xs max-sm:justify-between sm:gap-x-4 sm:text-sm">
              <Link href="/connections?tab=servers" className={inventoryLinkClassName}>
                <ServerIcon aria-hidden="true" className="size-3.5" />
                {data?.servers ?? "—"} {data?.servers === 1 ? "server" : "servers"}
              </Link>
              <Link href="/connections?tab=s3" className={inventoryLinkClassName}>
                <CloudIcon aria-hidden="true" className="size-3.5" />
                {data?.s3Profiles ?? "—"} S3{" "}
                <span className="hidden sm:inline">
                  {data?.s3Profiles === 1 ? "profile" : "profiles"}
                </span>
              </Link>
              <Link href="/connections?tab=git" className={inventoryLinkClassName}>
                <GitBranchIcon aria-hidden="true" className="size-3.5" />
                {data?.gitRepos ?? "—"} Git
              </Link>
              <Link href="/backups" className={inventoryLinkClassName}>
                <FolderIcon aria-hidden="true" className="size-3.5" />
                {data?.enabledBackups ?? "—"}/{data?.backups ?? "—"}{" "}
                <span className="sm:hidden">backups</span>
                <span className="hidden sm:inline">backups enabled</span>
              </Link>
            </div>
          </div>
        }
        actions={
          <>
            <DashboardStatusChip />
            {query.dataUpdatedAt ? (
              <span className="hidden text-xs text-muted-foreground lg:inline">
                Updated{" "}
                {formatDistanceToNow(new Date(query.dataUpdatedAt), {
                  addSuffix: true,
                })}
              </span>
            ) : null}
            <LoadingButton
              isLoading={query.isFetching}
              onClick={() => void query.refetch()}
              variant="outline"
              size="icon"
              hideTextWhenLoading={true}
              aria-label="Refresh dashboard"
            >
              <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
              <span className="sr-only">Refresh dashboard</span>
            </LoadingButton>
          </>
        }
      />

      <DashboardUpdateNotice />

      <QueryState
        query={{
          isLoading: query.isLoading || (query.isPending && !query.data),
          isError: query.isError,
          error: query.error,
          data: query.data,
          refetch: query.refetch,
        }}
        dataLabel="dashboard"
        loadingComponent={
          <div className="grid grid-cols-1 gap-4 sm:gap-6 md:grid-cols-2">
            {[...Array(2)].map((_, i) => (
              <div
                key={i}
                className="animate-pulse rounded-lg border bg-card p-4 shadow-xs sm:p-5"
              >
                <div className="mb-4 h-5 w-1/3 rounded bg-muted" />
                <div className="h-24 rounded bg-muted" />
              </div>
            ))}
          </div>
        }
      >
        {data ? (
          <>
            {data.backups === 0 ? (
              <BackupRecipesEmpty />
            ) : (
              <>
                {data.enabledBackups === 0 ? (
                  <Alert variant="warning" role="status">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-x-4">
                      <span>
                        All {data.backups} backup{data.backups === 1 ? "" : "s"} are
                        disabled — nothing will run on schedule.
                      </span>
                      <Link
                        href="/backups"
                        className="font-medium underline underline-offset-2 hover:no-underline"
                      >
                        Manage backups
                      </Link>
                    </AlertDescription>
                  </Alert>
                ) : null}

                <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-5">
                  <DashboardBackupStatus
                    days={data.days}
                    totalRuns={data.totalRuns}
                    successRate={data.successRate}
                    statusCounts={data.statusCounts}
                    daily={data.daily}
                    lastSuccess={data.lastSuccess}
                    overdue={overdue}
                    timeZone={data.timezone}
                  />

                  <DashboardStorageCard
                    avgBackupBytes={data.avgBackupBytes}
                    timeZone={data.timezone}
                  />
                </div>

                {data.lastFailure && !data.lastFailure.resolved ? (
                  <LastFailureCard failure={data.lastFailure} timeZone={data.timezone} />
                ) : null}
              </>
            )}

            <DashboardFriendStorage />

            {data.backups > 0 ? (
              <div className="grid grid-cols-1 gap-4 sm:gap-6 md:grid-cols-2">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle>
                      <h2 className="text-base font-semibold">Recent Activity</h2>
                    </CardTitle>
                    <CardDescription>
                      Latest runs · times in {data.timezone || "UTC"}
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {data.recentHistory.length > 0 ? (
                      <div className="divide-y">
                        {data.recentHistory.map((item) => {
                          const deliveryState = deriveDeliveryState({
                            status: item.status,
                            deliveryState: item.deliveryState,
                            mailboxPending: item.mailboxPending,
                            artifactPath: item.artifactPath,
                            destinationKind: item.backupConfig?.destinationKind,
                          })
                          const friendName = resolveFriendName(
                            peers,
                            peerIdFromArtifactPath(item.artifactPath)
                          )
                          return (
                          <Link
                            href={`/history/${item.id}`}
                            key={item.id}
                            className={activityRowClassName}
                          >
                            <div className="flex items-baseline justify-between gap-3">
                              <span className="truncate font-medium">
                                {item.backupConfig?.name || "Unnamed Backup"}
                              </span>
                              <span
                                className="shrink-0 text-xs tabular-nums text-muted-foreground"
                                title={formatInTimezone(
                                  new Date(item.startTime),
                                  data.timezone
                                )}
                              >
                                {formatInTimezone(
                                  new Date(item.startTime),
                                  data.timezone,
                                  SHORT_TIME
                                )}
                              </span>
                            </div>
                            <div className="mt-1 flex">
                              {deliveryState ? (
                                <DeliveryBadge
                                  state={deliveryState}
                                  friendName={friendName}
                                />
                              ) : (
                                <Badge
                                  variant={
                                    item.status === "success"
                                      ? "success"
                                      : item.status === "running"
                                        ? "info"
                                        : item.status === "failed"
                                          ? "destructive"
                                          : "muted"
                                  }
                                  className="capitalize"
                                >
                                  {item.status}
                                </Badge>
                              )}
                            </div>
                            {item.status === "failed" && item.errorSnippet ? (
                              <p
                                className="mt-1 line-clamp-2 break-words text-xs text-destructive"
                                title={item.errorSnippet}
                              >
                                {item.errorSnippet}
                              </p>
                            ) : null}
                            {deliveryState === "waiting" ? (
                              <p className="mt-1 text-xs text-muted-foreground">
                                Saved on this server — not yet on {friendName}&apos;s disk.
                              </p>
                            ) : null}
                          </Link>
                          )
                        })}
                        <div className="pt-3 text-center">
                          <Link
                            href="/history"
                            className="inline-block py-1 text-sm text-blue-700 hover:underline dark:text-blue-400"
                          >
                            View all activity
                          </Link>
                        </div>
                      </div>
                    ) : (
                      <div className="py-6 text-center text-muted-foreground">
                        <HistoryIcon
                          aria-hidden="true"
                          className="mx-auto mb-2 size-8 opacity-50"
                        />
                        <p>No recent backup activity found</p>
                        <p className="mt-1 text-sm">
                          Nothing has run in the last {data.days} days.
                        </p>
                        <Button variant="outline" size="sm" className="mt-3" asChild>
                          <Link href={runHref}>
                            <PlayIcon aria-hidden="true" className="h-4 w-4" />
                            Run a backup
                          </Link>
                        </Button>
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle>
                      <h2 className="text-base font-semibold">Upcoming Backups</h2>
                    </CardTitle>
                    <CardDescription>
                      Times in {data.timezone || "UTC"}
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {(data.upcomingBackups?.length ?? 0) > 0 ? (
                      <div className="divide-y">
                        {data.upcomingBackups.map((item, index) => (
                          <Link
                            href={`/backups/${item.id}`}
                            key={item.id}
                            className={cn(activityRowClassName, index >= 5 && "max-md:hidden")}
                          >
                            <div className="flex items-baseline justify-between gap-3">
                              <span className="truncate font-medium">{item.name}</span>
                              <span
                                className="shrink-0 text-xs tabular-nums text-muted-foreground"
                                title={item.nextRunFormatted ?? undefined}
                              >
                                {item.nextRun
                                  ? formatInTimezone(
                                      new Date(item.nextRun),
                                      item.timezone,
                                      SHORT_TIME
                                    )
                                  : item.nextRunFormatted || "—"}
                              </span>
                            </div>
                            <p className="truncate text-xs text-muted-foreground">
                              {item.scheduleLabel} ({item.schedule})
                            </p>
                          </Link>
                        ))}
                        <div className="pt-3 text-center">
                          <Link
                            href="/backups"
                            className="inline-block py-1 text-sm text-blue-700 hover:underline dark:text-blue-400"
                          >
                            View all backups
                          </Link>
                        </div>
                      </div>
                    ) : (
                      <div className="py-6 text-center text-muted-foreground">
                        <CalendarClockIcon
                          aria-hidden="true"
                          className="mx-auto mb-2 size-8 opacity-50"
                        />
                        <p>No scheduled backups</p>
                        <p className="mt-1 text-sm">
                          Enable a backup or add a schedule to see it here.
                        </p>
                      </div>
                    )}
                  </CardContent>
                </Card>
              </div>
            ) : null}

            <DashboardQuickActions
              servers={data.serverList ?? []}
              s3Profiles={data.s3ProfileList ?? []}
              backups={data.backupList ?? []}
            />
          </>
        ) : null}
      </QueryState>
    </PageLayout>
  )
}

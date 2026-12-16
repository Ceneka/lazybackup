import { errorSnippet } from "@/lib/backup/error-snippet"
import { successRate as calcSuccessRate } from "@/lib/backup/success-rate"
import { buildUpcomingEntry } from "@/lib/cron/next"
import { db } from "@/lib/db"
import {
  backupConfigs,
  backupHistory,
  gitRepos,
  s3Profiles,
  servers,
} from "@/lib/db/schema"
import { getAppTimezone } from "@/lib/settings/timezone"
import { dateKeyInTimeZone, zonedDayStart } from "@/lib/backup/local-date"
import { and, desc, eq, gt, gte, isNull, sql } from "drizzle-orm"
import { NextRequest, NextResponse } from "next/server"


/**
 * GET /api/dashboard - Aggregated dashboard data (default: last 30 days)
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const days = Math.min(
      365,
      Math.max(1, parseInt(searchParams.get("days") || "30", 10) || 30)
    )

    const timeZone = await getAppTimezone()
    const todayKey = dateKeyInTimeZone(new Date(), timeZone)
    const [todayYear, todayMonth, todayDay] = todayKey.split("-").map(Number)
    const dayKeys: string[] = []
    for (let i = 0; i < days; i++) {
      const d = new Date(
        Date.UTC(todayYear, todayMonth - 1, todayDay - (days - 1 - i))
      )
      const y = d.getUTCFullYear()
      const m = String(d.getUTCMonth() + 1).padStart(2, "0")
      const day = String(d.getUTCDate()).padStart(2, "0")
      dayKeys.push(`${y}-${m}-${day}`)
    }
    const since = zonedDayStart(dayKeys[0], timeZone)
    const windowWhere = gte(backupHistory.startTime, since)
    // A failed attempt recovered by a later successful retry is not counted
    // as a failure in dashboard totals/daily rates or the active-failure card.
    const excludeRecoveredFailures = sql`coalesce(${backupHistory.retryState}, '') <> 'recovered'`

    // Map each run's start_time to its app-timezone calendar-day index in SQL so
    // the daily chart only transfers one row per (day, status) instead of every
    // history row in the window. Boundaries use the same zonedDayStart helper as
    // `since`; rows outside the window/dayKeys get -1 and are ignored.
    const nextDay = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay + 1))
    const nextDayKey = `${nextDay.getUTCFullYear()}-${String(
      nextDay.getUTCMonth() + 1
    ).padStart(2, "0")}-${String(nextDay.getUTCDate()).padStart(2, "0")}`
    const dayBoundariesSec = [...dayKeys, nextDayKey].map((key) =>
      Math.floor(zonedDayStart(key, timeZone).getTime() / 1000)
    )
    const dayBucket = sql<number>`case ${sql.join(
      dayBoundariesSec
        .slice(1)
        .map(
          (boundary, index) =>
            sql`when ${backupHistory.startTime} < ${boundary} then ${index}`
        ),
      sql` `
    )} else -1 end`

    // One round trip for the five table counts; independent reads run together.
    const [
      countsRow,
      serverList,
      s3ProfileList,
      backupList,
      statusCountsQuery,
      waitingDeliveryRow,
      sizeAgg,
      dailyCountRows,
      recentHistoryRows,
      lastFailedRow,
      lastSuccessRow,
      enabledConfigs,
    ] = await Promise.all([
      db.get<{
        servers: number
        s3Profiles: number
        gitRepos: number
        backups: number
        enabledBackups: number
      }>(sql`
        select
          (select count(*) from ${servers}) as servers,
          (select count(*) from ${s3Profiles}) as s3Profiles,
          (select count(*) from ${gitRepos}) as gitRepos,
          (select count(*) from ${backupConfigs}) as backups,
          (select count(*) from ${backupConfigs} where ${backupConfigs.enabled} = 1) as enabledBackups
      `),
      db
        .select({
          id: servers.id,
          name: servers.name,
          host: servers.host,
          port: servers.port,
        })
        .from(servers)
        .orderBy(servers.name),
      db
        .select({
          id: s3Profiles.id,
          name: s3Profiles.name,
          bucket: s3Profiles.bucket,
          endpoint: s3Profiles.endpoint,
        })
        .from(s3Profiles)
        .orderBy(s3Profiles.name),
      db
        .select({
          id: backupConfigs.id,
          name: backupConfigs.name,
          enabled: backupConfigs.enabled,
        })
        .from(backupConfigs)
        .orderBy(backupConfigs.name),
      db
        .select({
          status: backupHistory.status,
          count: sql<number>`count(*)`,
        })
        .from(backupHistory)
        .where(and(windowWhere, excludeRecoveredFailures))
        .groupBy(backupHistory.status),
      // A peer backup is `success` once staged locally; it is not off-site until
      // the friend ACKs. Keep those out of "delivered" success counts.
      db
        .select({ count: sql<number>`count(*)` })
        .from(backupHistory)
        .where(
          and(
            windowWhere,
            eq(backupHistory.status, "success"),
            eq(backupHistory.mailboxPending, true)
          )
        )
        .then((rows) => rows[0]),
      db
        .select({
          totalTransferred: sql<number>`coalesce(sum(${backupHistory.transferredSize}), 0)`,
          totalSize: sql<number>`coalesce(sum(${backupHistory.totalSize}), 0)`,
          avgSize: sql<number>`coalesce(avg(${backupHistory.totalSize}), 0)`,
        })
        .from(backupHistory)
        .where(and(windowWhere, sql`${backupHistory.status} = 'success'`))
        .then((rows) => rows[0]),
      db
        .select({
          dayIndex: dayBucket,
          status: backupHistory.status,
          count: sql<number>`count(*)`,
        })
        .from(backupHistory)
        .where(and(windowWhere, excludeRecoveredFailures))
        .groupBy(dayBucket, backupHistory.status),
      // Explicit column lists (plain joins instead of relational `with`) keep
      // secrets — server passwords/private keys, S3 keys, config secrets — out
      // of every SELECT and out of memory.
      db
        .select({
          id: backupHistory.id,
          status: backupHistory.status,
          startTime: backupHistory.startTime,
          errorMessage: backupHistory.errorMessage,
          mailboxPending: backupHistory.mailboxPending,
          artifactPath: backupHistory.artifactPath,
          configName: backupConfigs.name,
          configDestinationKind: backupConfigs.destinationKind,
        })
        .from(backupHistory)
        .leftJoin(backupConfigs, eq(backupHistory.configId, backupConfigs.id))
        .orderBy(desc(backupHistory.startTime))
        .limit(5),
      db
        .select({
          id: backupHistory.id,
          configId: backupHistory.configId,
          startTime: backupHistory.startTime,
          errorMessage: backupHistory.errorMessage,
          configName: backupConfigs.name,
        })
        .from(backupHistory)
        .leftJoin(backupConfigs, eq(backupHistory.configId, backupConfigs.id))
        .where(
          and(
            eq(backupHistory.status, "failed"),
            windowWhere,
            excludeRecoveredFailures
          )
        )
        .orderBy(desc(backupHistory.startTime))
        .limit(1)
        .then((rows) => rows[0]),
      db
        .select({
          id: backupHistory.id,
          configId: backupHistory.configId,
          startTime: backupHistory.startTime,
          configName: backupConfigs.name,
        })
        .from(backupHistory)
        .leftJoin(backupConfigs, eq(backupHistory.configId, backupConfigs.id))
        .where(eq(backupHistory.status, "success"))
        .orderBy(desc(backupHistory.startTime))
        .limit(1)
        .then((rows) => rows[0]),
      db
        .select({
          id: backupConfigs.id,
          name: backupConfigs.name,
          schedule: backupConfigs.schedule,
          serverName: servers.name,
        })
        .from(backupConfigs)
        .leftJoin(servers, eq(backupConfigs.serverId, servers.id))
        // Copies have no schedule of their own (placeholder cron): a parent run
        // triggers them, so they never belong in "Upcoming backups".
        .where(
          and(eq(backupConfigs.enabled, true), isNull(backupConfigs.copyOfConfigId))
        ),
    ])

    const statusCounts = statusCountsQuery.reduce(
      (acc, { status, count }) => {
        acc[status as keyof typeof acc] = Number(count)
        return acc
      },
      { running: 0, success: 0, failed: 0 }
    )

    const waitingDelivery = Number(waitingDeliveryRow?.count || 0)
    const deliveredSuccess = Math.max(0, statusCounts.success - waitingDelivery)

    const totalInWindow =
      statusCounts.running + statusCounts.success + statusCounts.failed
    const finishedInWindow = statusCounts.success + statusCounts.failed
    const successRate = calcSuccessRate(statusCounts.success, finishedInWindow)

    const byDay: Record<string, { success: number; failed: number; running: number }> = {}
    for (const key of dayKeys) {
      byDay[key] = { success: 0, failed: 0, running: 0 }
    }

    for (const row of dailyCountRows) {
      const dayIndex = Number(row.dayIndex)
      if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= dayKeys.length) {
        continue
      }
      const key = dayKeys[dayIndex]
      if (row.status === "success" || row.status === "failed" || row.status === "running") {
        byDay[key][row.status] += Number(row.count)
      }
    }

    const daily = dayKeys.map((date) => ({
      date,
      ...byDay[date],
      total: byDay[date].success + byDay[date].failed + byDay[date].running,
    }))

    const recentHistory = recentHistoryRows.map((row) => ({
      id: row.id,
      status: row.status,
      startTime: new Date(row.startTime).toISOString(),
      errorSnippet: errorSnippet(row.errorMessage),
      mailboxPending: row.mailboxPending,
      artifactPath: row.artifactPath,
      backupConfig:
        row.configName !== null
          ? {
              name: row.configName,
              destinationKind: row.configDestinationKind,
            }
          : null,
    }))

    let lastFailure: {
      id: string
      configId: string
      configName: string
      startTime: string
      errorSnippet: string | null
      resolved: boolean
      successesSince: number
    } | null = null
    if (lastFailedRow) {
      const [newerSuccess, [successCountRow]] = await Promise.all([
        db.query.backupHistory.findFirst({
          where: and(
            eq(backupHistory.configId, lastFailedRow.configId),
            eq(backupHistory.status, "success"),
            gt(backupHistory.startTime, lastFailedRow.startTime)
          ),
          columns: { id: true },
        }),
        db
          .select({ count: sql<number>`count(*)` })
          .from(backupHistory)
          .where(
            and(
              eq(backupHistory.status, "success"),
              gt(backupHistory.startTime, lastFailedRow.startTime)
            )
          ),
      ])
      lastFailure = {
        id: lastFailedRow.id,
        configId: lastFailedRow.configId,
        configName: lastFailedRow.configName || "Unnamed Backup",
        startTime: new Date(lastFailedRow.startTime).toISOString(),
        errorSnippet: errorSnippet(lastFailedRow.errorMessage),
        resolved: Boolean(newerSuccess),
        successesSince: Number(successCountRow?.count || 0),
      }
    }

    const lastSuccess = lastSuccessRow
      ? {
          id: lastSuccessRow.id,
          configId: lastSuccessRow.configId,
          configName: lastSuccessRow.configName || "Unnamed Backup",
          startTime: new Date(lastSuccessRow.startTime).toISOString(),
        }
      : null

    const upcomingBackups = enabledConfigs
      .map((config) =>
        buildUpcomingEntry(
          {
            id: config.id,
            name: config.name,
            schedule: config.schedule,
            server:
              config.serverName !== null ? { name: config.serverName } : null,
          },
          timeZone
        )
      )
      .filter((entry) => entry.nextRun)
      .sort((a, b) => {
        if (!a.nextRun || !b.nextRun) return 0
        return a.nextRun.localeCompare(b.nextRun)
      })
      .slice(0, 8)

    return NextResponse.json({
      days,
      since: since.toISOString(),
      servers: Number(countsRow?.servers || 0),
      s3Profiles: Number(countsRow?.s3Profiles || 0),
      gitRepos: Number(countsRow?.gitRepos || 0),
      backups: Number(countsRow?.backups || 0),
      enabledBackups: Number(countsRow?.enabledBackups || 0),
      serverList,
      s3ProfileList: s3ProfileList.map((row) => ({
        ...row,
        bucket: row.bucket.trim(),
      })),
      backupList,
      statusCounts,
      totalRuns: totalInWindow,
      successRate,
      waitingDelivery,
      deliveredSuccess,
      transferredBytes: Number(sizeAgg?.totalTransferred || 0),
      reportedBackupBytes: Number(sizeAgg?.totalSize || 0),
      avgBackupBytes: Math.round(Number(sizeAgg?.avgSize || 0)),
      daily,
      recentHistory,
      lastFailure,
      lastSuccess,
      timezone: timeZone,
      upcomingBackups,
    })
  } catch (error) {
    console.error("Error fetching dashboard data:", error)
    return NextResponse.json(
      { error: "Failed to fetch dashboard data" },
      { status: 500 }
    )
  }
}

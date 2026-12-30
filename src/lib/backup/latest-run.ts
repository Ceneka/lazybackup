import { db } from '@/lib/db'
import { backupHistory } from '@/lib/db/schema'
import { and, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm'
import { RECENT_RUNS_LIMIT, recentRunOutcome, type RecentRun } from './recent-runs'
import { isRunActive } from './run-control'
import {
  toLatestRunSummary,
  type HistoryRunRow,
  type LatestRunSummary,
} from './run-status'

const latestRunColumns = {
  id: true,
  configId: true,
  status: true,
  startTime: true,
  endTime: true,
  errorMessage: true,
} as const

/** Summary plus whether a `running` row is really executing in this process. */
function summarize(row: HistoryRunRow): LatestRunSummary {
  const summary = toLatestRunSummary(row)
  return row.status === 'running'
    ? { ...summary, live: isRunActive(row.id) }
    : summary
}

/** Latest history row for one backup config (list + detail API projections). */
export async function getLatestRun(configId: string): Promise<LatestRunSummary | null> {
  const row = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.configId, configId),
    orderBy: [desc(backupHistory.startTime)],
    columns: latestRunColumns,
  })
  return row ? summarize(row) : null
}

/**
 * Latest history row per config in one query (window function CTE), so the
 * backups list does not run one query per card.
 */
export async function listLatestRunsByConfig(
  configIds?: readonly string[]
): Promise<Map<string, LatestRunSummary>> {
  const runs = new Map<string, LatestRunSummary>()
  if (configIds && configIds.length === 0) return runs

  const ranked = db.$with('ranked_backup_history').as(
    db
      .select({
        id: backupHistory.id,
        configId: backupHistory.configId,
        status: backupHistory.status,
        startTime: backupHistory.startTime,
        endTime: backupHistory.endTime,
        errorMessage: backupHistory.errorMessage,
        rank: sql<number>`row_number() over (
          partition by ${backupHistory.configId}
          order by ${backupHistory.startTime} desc
        )`.as('rank'),
      })
      .from(backupHistory)
      .where(configIds ? inArray(backupHistory.configId, [...configIds]) : undefined)
  )

  const rows = await db
    .with(ranked)
    .select({
      id: ranked.id,
      configId: ranked.configId,
      status: ranked.status,
      startTime: ranked.startTime,
      endTime: ranked.endTime,
      errorMessage: ranked.errorMessage,
    })
    .from(ranked)
    .where(eq(ranked.rank, 1))

  for (const row of rows) {
    runs.set(row.configId, summarize(row))
  }
  return runs
}

/**
 * Outcome of the newest runs per config, newest first. Ranks on the
 * (config_id, start_time) index first: reading the other columns of every row
 * would walk past all the stored logs.
 */
export async function listRecentRunsByConfig(
  configIds: readonly string[],
  limit: number = RECENT_RUNS_LIMIT,
  database: Pick<typeof db, 'select' | '$with' | 'with'> = db
): Promise<Map<string, RecentRun[]>> {
  const runs = new Map<string, RecentRun[]>()
  if (configIds.length === 0) return runs

  const ranked = database.$with('ranked_recent_runs').as(
    database
      .select({
        rowId: sql<number>`${backupHistory}.rowid`.as('row_id'),
        rank: sql<number>`row_number() over (
          partition by ${backupHistory.configId}
          order by ${backupHistory.startTime} desc
        )`.as('rank'),
      })
      .from(backupHistory)
      .where(inArray(backupHistory.configId, [...configIds]))
  )
  const rows = await database
    .with(ranked)
    .select({
      id: backupHistory.id,
      configId: backupHistory.configId,
      status: backupHistory.status,
      startTime: backupHistory.startTime,
      errorMessage: backupHistory.errorMessage,
      retryState: backupHistory.retryState,
      mailboxPending: backupHistory.mailboxPending,
      damaged: isNotNull(backupHistory.artifactDamage),
      hasWarnings: backupHistory.hasWarnings,
    })
    .from(ranked)
    .innerJoin(backupHistory, sql`${backupHistory}.rowid = ${ranked.rowId}`)
    .where(lte(ranked.rank, limit))
    .orderBy(desc(backupHistory.startTime))

  for (const row of rows) {
    const list = runs.get(row.configId) ?? []
    list.push({
      id: row.id,
      outcome: recentRunOutcome({ ...row, damaged: Boolean(row.damaged) }),
      startTime: row.startTime.toISOString(),
    })
    runs.set(row.configId, list)
  }
  return runs
}

/**
 * End time of the latest successful run per config: what "overdue" is measured
 * from (an interrupted or failed run is not a backup).
 */
export async function listLastSuccessEndByConfig(
  configIds?: readonly string[],
  database: Pick<typeof db, 'select'> = db
): Promise<Map<string, Date>> {
  const ended = new Map<string, Date>()
  if (configIds && configIds.length === 0) return ended

  const rows = await database
    .select({
      configId: backupHistory.configId,
      endTime: sql<number>`max(${backupHistory.endTime})`,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.status, 'success'),
        isNotNull(backupHistory.endTime),
        configIds ? inArray(backupHistory.configId, [...configIds]) : undefined
      )
    )
    .groupBy(backupHistory.configId)

  // Raw aggregate: seconds, not the column's Date mapping.
  for (const row of rows) ended.set(row.configId, new Date(Number(row.endTime) * 1000))
  return ended
}

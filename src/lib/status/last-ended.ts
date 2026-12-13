import { backupHistory } from '@/lib/db/schema';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';

export type StatusDatabase = LibSQLDatabase<typeof schemaTypes>;

/**
 * The exact per-config latest-`end_time` query used by the Status page.
 *
 * A window CTE keeps one row per config instead of loading every history row
 * (including logs paging) into memory. Running rows never have an `end_time`
 * and are excluded, so an interrupted run cannot hide the last finished one.
 *
 * Exported as a builder so the equivalence test can run it against a throwaway
 * database without mocking `@/lib/db`.
 */
export function lastEndedRunsQuery(
  database: StatusDatabase,
  configIds: readonly string[]
) {
  const ranked = database.$with('status_last_ended').as(
    database
      .select({
        configId: backupHistory.configId,
        endTime: backupHistory.endTime,
        rank: sql<number>`row_number() over (
          partition by ${backupHistory.configId}
          order by ${backupHistory.endTime} desc
        )`.as('rank'),
      })
      .from(backupHistory)
      .where(
        and(
          inArray(backupHistory.configId, [...configIds]),
          ne(backupHistory.status, 'running'),
          isNotNull(backupHistory.endTime)
        )
      )
  );

  return database
    .with(ranked)
    .select({ configId: ranked.configId, endTime: ranked.endTime })
    .from(ranked)
    .where(eq(ranked.rank, 1));
}

/** Latest finished-run end time per backup config. */
export async function listLastEndedByConfig(
  configIds: readonly string[]
): Promise<Map<string, Date>> {
  const ended = new Map<string, Date>();
  if (configIds.length === 0) return ended;

  const { db } = await import('@/lib/db');
  const rows = await lastEndedRunsQuery(db as StatusDatabase, configIds);
  for (const row of rows) {
    if (!row.endTime) continue;
    ended.set(row.configId, new Date(row.endTime));
  }
  return ended;
}

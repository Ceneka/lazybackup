import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';

/**
 * True when the config has at least one history row whose run snapshot had
 * `enableDedup: true`. Callers pass this to retention so chunk GC still runs
 * after dedup is switched off while dedup runs remain in history.
 *
 * One indexed `LIMIT 1` lookup; `CASE json_valid` keeps a malformed snapshot
 * from failing the whole query (SQLite evaluates CASE branches lazily).
 */
export async function configHasDedupHistory(configId: string): Promise<boolean> {
  try {
    const rows = await db
      .select({ id: backupHistory.id })
      .from(backupHistory)
      .where(
        and(
          eq(backupHistory.configId, configId),
          sql`CASE WHEN json_valid(${backupHistory.configSnapshot}) THEN json_extract(${backupHistory.configSnapshot}, '$.enableDedup') END = 1`
        )
      )
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    console.warn(`Failed to check dedup history for ${configId}:`, error);
    return false;
  }
}

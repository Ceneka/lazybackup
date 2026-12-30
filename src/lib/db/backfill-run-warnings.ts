import { sql } from 'drizzle-orm';
import { hasRunWarnings } from '@/lib/backup/run-warnings';
import type { SqlRunner } from './pragmas';

/**
 * Successful runs written before `has_warnings` existed: read it from the
 * stored log. Rows are marked one by one, so an interrupted start goes on
 * where it stopped, and later starts find nothing to do.
 */
export async function backfillRunWarnings(run: SqlRunner): Promise<void> {
  // No line can count without one of these words; do not load those logs.
  await run(sql`
    UPDATE backup_history SET has_warnings = 0
    WHERE status = 'success' AND has_warnings IS NULL
      AND (log_output IS NULL OR NOT (
        log_output LIKE '%warning%' OR log_output LIKE '%failed%' OR log_output LIKE '%low disk%'
      ))
  `);
  const pending = await run(
    sql`SELECT id FROM backup_history WHERE status = 'success' AND has_warnings IS NULL`
  );
  for (const { id } of pending.rows as unknown as { id: string }[]) {
    const found = await run(sql`SELECT log_output FROM backup_history WHERE id = ${id}`);
    const log = (found.rows[0] as unknown as { log_output: string | null } | undefined)?.log_output;
    await run(
      sql`UPDATE backup_history SET has_warnings = ${hasRunWarnings(log) ? 1 : 0} WHERE id = ${id}`
    );
  }
}

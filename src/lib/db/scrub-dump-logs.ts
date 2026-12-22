import { sql } from 'drizzle-orm';
import type { SqlRunner } from './pragmas';

const DUMP_MARKER = '--- dump stdout ---';
/** Written by the log cap and by the janitor when only the tail of a log is kept. */
const TRUNCATED_PREFIX = '…[truncated ';
export const SCRUBBED_LOG_NOTE =
  '[Log section removed: an older LazyBackup version saved database contents here.]';

/**
 * Up to 0.9.1, a native dump of a database on this host copied the dump itself
 * into the run log, where anyone allowed to read History could see it. Remove
 * that data from stored logs. A large dump pushed the section header out of the
 * capped log, so a truncated log of a database run is all dump data: without
 * this bug those logs are a few lines long. Safe to run on every start.
 */
export async function scrubDumpDataFromLogs(run: SqlRunner): Promise<void> {
  const isDatabaseRun = sql`
    COALESCE(
      CASE WHEN json_valid(config_snapshot) THEN json_extract(config_snapshot, '$.sourceType') END,
      (SELECT source_type FROM backup_configs WHERE backup_configs.id = backup_history.config_id)
    ) = 'database'`;
  await run(sql`
    UPDATE backup_history
    SET log_output = substr(log_output, 1, instr(log_output, ${DUMP_MARKER}) - 1) || ${SCRUBBED_LOG_NOTE}
    WHERE ${isDatabaseRun} AND instr(log_output, ${DUMP_MARKER}) > 0
  `);
  await run(sql`
    UPDATE backup_history
    SET log_output = ${SCRUBBED_LOG_NOTE}
    WHERE ${isDatabaseRun} AND substr(log_output, 1, ${TRUNCATED_PREFIX.length}) = ${TRUNCATED_PREFIX}
  `);
}

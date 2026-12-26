/**
 * How many objects a database held when it was backed up. The run writes them to
 * its own log as one line; a restore test reads the line back and compares.
 */
export const OBJECT_KINDS = ['tables', 'views', 'routines', 'triggers', 'events'] as const;
export type DatabaseObjectKind = (typeof OBJECT_KINDS)[number];
export type DatabaseObjectCounts = Record<DatabaseObjectKind, number>;

export const OBJECT_COUNTS_LOG_PREFIX = 'Database objects at backup:';

export function formatObjectCounts(counts: DatabaseObjectCounts): string {
  return `${OBJECT_COUNTS_LOG_PREFIX} ${OBJECT_KINDS.map((kind) => `${kind}=${counts[kind]}`).join(' ')}`;
}

/** Last recorded line in a run log, or null for older runs. */
export function parseObjectCounts(log: string | null | undefined): DatabaseObjectCounts | null {
  const at = (log ?? '').lastIndexOf(OBJECT_COUNTS_LOG_PREFIX);
  if (at < 0) return null;
  const line = log!.slice(at + OBJECT_COUNTS_LOG_PREFIX.length).split(/\r?\n/, 1)[0]!;
  const counts = {} as DatabaseObjectCounts;
  for (const kind of OBJECT_KINDS) {
    const match = new RegExp(`\\b${kind}=(\\d+)\\b`).exec(line);
    if (!match) return null;
    counts[kind] = Number(match[1]);
  }
  return counts;
}

/**
 * Lower count of each kind: an object created or dropped while the dump ran may
 * or may not be in it, and must not make a restore test fail.
 */
export function minObjectCounts(
  a: DatabaseObjectCounts,
  b: DatabaseObjectCounts
): DatabaseObjectCounts {
  const counts = {} as DatabaseObjectCounts;
  for (const kind of OBJECT_KINDS) counts[kind] = Math.min(a[kind], b[kind]);
  return counts;
}

/** `2 of 5 tables, 1 of 1 triggers`, or null when nothing is missing. */
export function describeMissingObjects(
  recorded: DatabaseObjectCounts,
  restored: DatabaseObjectCounts
): string | null {
  const missing = OBJECT_KINDS.filter((kind) => restored[kind] < recorded[kind]).map(
    (kind) => `${recorded[kind] - restored[kind]} of ${recorded[kind]} ${kind}`
  );
  return missing.length > 0 ? missing.join(', ') : null;
}

function sqlString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** One row: `counts`, then the kinds in {@link OBJECT_KINDS} order. */
export function objectCountsQuery(
  engine: 'postgres' | 'mysql' | 'mariadb',
  database: string
): string {
  if (engine === 'postgres') {
    // Objects that belong to an extension come back with CREATE EXTENSION.
    const own = (catalog: string, alias: string) =>
      `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${alias}.oid AND d.deptype = 'e')`;
    const schema = `n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'`;
    const relations = (kinds: string) =>
      `(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN (${kinds}) AND ${schema} AND ${own('pg_class', 'c')})`;
    return `SELECT 'counts', ${relations("'r','p'")}, ${relations("'v','m'")}, (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${schema} AND ${own('pg_proc', 'p')}), (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${schema} AND ${own('pg_class', 'c')}), 0`;
  }
  const db = sqlString(database);
  const count = (table: string, column: string, extra = '') =>
    `(SELECT COUNT(*) FROM information_schema.${table} WHERE ${column} = ${db}${extra})`;
  return `SELECT 'counts', ${count('tables', 'table_schema', " AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED')")}, ${count('tables', 'table_schema', " AND table_type = 'VIEW'")}, ${count('routines', 'routine_schema')}, ${count('triggers', 'trigger_schema')}, ${count('events', 'event_schema')}`;
}

/** Parse the row of {@link objectCountsQuery} out of client output. */
export function parseObjectCountsRow(stdout: string): DatabaseObjectCounts | null {
  const row = stdout.split(/\r?\n/).find((line) => /^counts[\t|]/.test(line));
  if (!row) return null;
  const values = row.split(/[\t|]/).slice(1).map(Number);
  if (values.length < OBJECT_KINDS.length || values.some((value) => !Number.isInteger(value))) {
    return null;
  }
  const counts = {} as DatabaseObjectCounts;
  OBJECT_KINDS.forEach((kind, index) => {
    counts[kind] = values[index]!;
  });
  return counts;
}

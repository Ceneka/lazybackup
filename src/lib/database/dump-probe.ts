/**
 * Checks made right before a PostgreSQL / MySQL / MariaDB dump, with the same
 * client, host and credentials.
 *
 * Whatever the dump will leave out becomes one WARNING line in the run log; a
 * failed check never fails the run. The one exception is a dump that is known
 * not to load anywhere the source could be restored (see `error`).
 */
import type { SshSession } from '@/lib/ssh/session';
import {
  buildClientQueryCommand,
  buildDumpClientVersionCommand,
  localDatabaseRunner,
  probeMysqlEventsLocal,
  probeMysqlEventsRemote,
  remoteDatabaseRunner,
  type DatabaseCommandRunner,
  type DatabaseConnection,
  type DumpOptions,
} from './index';
import {
  formatObjectCounts,
  minObjectCounts,
  objectCountsQuery,
  parseObjectCountsRow,
  type DatabaseObjectCounts,
} from './object-counts';

export type DatabaseDumpProbe = {
  dumpOptions: DumpOptions;
  warnings: string[];
  /** Object counts before the dump; null when they could not be counted (always null for SQLite). */
  counts: DatabaseObjectCounts | null;
  /**
   * Count the objects again after the dump and return the log line for the run
   * (empty when they could not be counted, and for SQLite, whose dump script
   * reports its own).
   */
  finish: () => Promise<string>;
};

/** `mysqldump  Ver 10.13 Distrib 5.7.44, …` / `mysqldump  Ver 8.0.46 for …` */
export function supportsGtidPurgedOption(versionText: string): boolean {
  if (!/mysqldump/i.test(versionText) || /mariadb/i.test(versionText)) return false;
  const match =
    /Distrib (\d+)\.(\d+)/.exec(versionText) ?? /Ver (\d+)\.(\d+)\.\d+/.exec(versionText);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 5 || (major === 5 && minor >= 6);
}

type Grant = { privileges: string[]; scope: string };

function parseGrant(line: string): Grant | null {
  const match = /^GRANT (.+?) ON (?:(?:FUNCTION|PROCEDURE|PACKAGE|PACKAGE BODY|TABLE) )?(\S+) TO /.exec(
    line
  );
  if (!match) return null;
  return {
    // Column lists (`SELECT (a, b)`) are not database-wide privileges.
    privileges: match[1]!
      .replace(/ALL PRIVILEGES/, 'ALL')
      .split(/,\s*(?![^(]*\))/)
      .map((privilege) => privilege.trim().toUpperCase()),
    scope: match[2]!,
  };
}

/** Does a `` `db`.* `` scope (with `_` / `%` wildcards) cover `database`? */
function scopeCovers(scope: string, database: string): boolean {
  if (scope === '*.*') return true;
  const match = /^[`'"]((?:[^`]|``)*)[`'"]\.\*$/.exec(scope);
  if (!match) return false;
  const pattern = match[1]!
    .replace(/``/g, '`')
    .replace(/\\([_%])|([_%])|([^\w])/g, (_all, escaped, wildcard, other) =>
      escaped ? escaped : wildcard ? (wildcard === '%' ? '.*' : '.') : `\\${other}`
    );
  try {
    return new RegExp(`^${pattern}$`).test(database);
  } catch {
    return false;
  }
}

/** What the account cannot see: MySQL then leaves it out of a dump silently. */
export function mysqlGrantGaps(
  grantLines: string[],
  database: string
): { triggers: boolean; routines: boolean } {
  const grants = grantLines.map(parseGrant).filter((grant): grant is Grant => grant !== null);
  const has = (names: string[], covers: (scope: string) => boolean) =>
    grants.some(
      (grant) =>
        covers(grant.scope) && grant.privileges.some((privilege) => names.includes(privilege))
    );
  const onDatabase = (scope: string) => scopeCovers(scope, database);
  return {
    triggers: !has(['ALL', 'TRIGGER'], onDatabase),
    // With one of the database-level privileges the routine is listed, and a
    // definition that may not be read makes the dump fail loudly.
    routines: !(
      has(
        ['ALL', 'EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE', 'SHOW CREATE ROUTINE'],
        onDatabase
      ) ||
      has(['SELECT', 'SHOW_ROUTINE'], (scope) => scope === '*.*') ||
      has(['ALL', 'SELECT'], (scope) => /^`mysql`\.(?:\*|`proc`)$/.test(scope))
    ),
  };
}

function rowValue(stdout: string, name: string): string | null {
  const row = stdout.split(/\r?\n/).find((line) => line.startsWith(`${name}\t`));
  return row ? row.slice(name.length + 1) : null;
}

function grantWarnings(conn: DatabaseConnection, gaps: ReturnType<typeof mysqlGrantGaps>) {
  const user = conn.user || '<user>';
  const line = (what: string, privilege: string, grant: string) =>
    `WARNING: ${what} in this database, if there are any, were not included in this dump because the backup user has no ${privilege} privilege and MySQL/MariaDB hides them without an error. To include them: ${grant} TO '${user}'@'%';`;
  const warnings: string[] = [];
  if (gaps.triggers) {
    warnings.push(
      line('triggers', 'TRIGGER', `GRANT TRIGGER ON \`${conn.database}\`.*`)
    );
  }
  if (gaps.routines) {
    warnings.push(
      line(
        'stored procedures and functions',
        'SHOW_ROUTINE (MySQL 8) or SELECT on mysql.proc (MySQL 5.7, MariaDB)',
        'GRANT SHOW_ROUTINE ON *.*'
      )
    );
  }
  return warnings;
}

async function probeMysql(
  conn: DatabaseConnection,
  run: DatabaseCommandRunner,
  signal?: AbortSignal
): Promise<{ gtidPurgedOff: boolean; warnings: string[]; counts: DatabaseObjectCounts | null }> {
  const query = async (sql: string) => {
    try {
      return (
        await run((passwordFile) => buildClientQueryCommand(conn, sql, { passwordFile }), signal)
      ).stdout;
    } catch {
      signal?.throwIfAborted();
      return '';
    }
  };
  let clientVersion = '';
  try {
    clientVersion = (await run(() => buildDumpClientVersionCommand(conn), signal)).stdout;
  } catch {
    signal?.throwIfAborted();
  }
  const db = `'${conn.database}'`;
  // The client stops at the first error; the newest column comes last.
  const stdout = await query(
    [
      `SELECT 'version', VERSION()`,
      objectCountsQuery(conn.engine as 'mysql' | 'mariadb', conn.database),
      'SHOW GRANTS',
      `SELECT 'versioned', COUNT(*) FROM information_schema.tables WHERE table_schema = ${db} AND table_type = 'SYSTEM VERSIONED'`,
      `SELECT 'generated', COUNT(DISTINCT table_name) FROM information_schema.columns WHERE table_schema = ${db} AND generation_expression <> ''`,
    ].join('; ')
  );

  const warnings: string[] = [];
  const serverVersion = rowValue(stdout, 'version') ?? '';
  const generated = Number(rowValue(stdout, 'generated') ?? 0);
  if (generated > 0 && /mariadb/i.test(clientVersion) && serverVersion && !/mariadb/i.test(serverVersion)) {
    throw new Error(
      `Database ${conn.database} has ${generated} table(s) with generated columns on MySQL ${serverVersion}, but the installed mysqldump is MariaDB's: its dump writes values for those columns and MySQL refuses to load it. Use the Docker client of the MySQL container, or install MySQL's own client (mysql-community-client).`
    );
  }
  const versioned = Number(rowValue(stdout, 'versioned') ?? 0);
  if (versioned > 0) {
    warnings.push(
      `WARNING: ${versioned} system-versioned table(s): only the current rows are in this dump, their history is not included. Dump them separately with "mariadb-dump --dump-history" (MariaDB 10.11 or newer) if you need the history.`
    );
  }

  let grants = stdout.split(/\r?\n/).filter((line) => line.startsWith('GRANT '));
  if (grants.length > 0) {
    let gaps = mysqlGrantGaps(grants, conn.database);
    if ((gaps.triggers || gaps.routines) && grants.some((line) => !/ ON /.test(line))) {
      // MySQL 8 lists a role without its privileges unless it is named.
      const roles = rowValue(await query("SELECT 'role', CURRENT_ROLE()"), 'role') ?? '';
      if (/^`(?:[^`]|``)*`@`(?:[^`]|``)*`(?:,`(?:[^`]|``)*`@`(?:[^`]|``)*`)*$/.test(roles)) {
        const expanded = await query(`SHOW GRANTS FOR CURRENT_USER() USING ${roles}`);
        grants = expanded.split(/\r?\n/).filter((line) => line.startsWith('GRANT '));
        gaps = mysqlGrantGaps(grants, conn.database);
      }
    }
    warnings.push(...grantWarnings(conn, gaps));
  }
  return {
    gtidPurgedOff: supportsGtidPurgedOption(clientVersion),
    warnings,
    counts: parseObjectCountsRow(stdout),
  };
}

export async function probeDatabaseDump(options: {
  conn: DatabaseConnection;
  /** Control session of the source server; omitted for a source on this host. */
  ssh?: SshSession | null;
  signal?: AbortSignal;
  /** Test seam. */
  run?: DatabaseCommandRunner;
}): Promise<DatabaseDumpProbe> {
  const { conn, ssh, signal } = options;
  if (conn.engine === 'sqlite') {
    return { dumpOptions: {}, warnings: [], counts: null, finish: async () => '' };
  }
  const run =
    options.run ?? (ssh ? remoteDatabaseRunner(ssh, conn) : localDatabaseRunner(conn));
  const engine = conn.engine;
  const count = async (): Promise<DatabaseObjectCounts | null> => {
    try {
      const result = await run(
        (passwordFile) =>
          buildClientQueryCommand(conn, objectCountsQuery(engine, conn.database), { passwordFile }),
        signal
      );
      return parseObjectCountsRow(result.stdout);
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  };

  const dumpOptions: DumpOptions = {};
  const warnings: string[] = [];
  let before: DatabaseObjectCounts | null;
  if (engine === 'postgres') {
    before = await count();
  } else {
    const events = ssh
      ? await probeMysqlEventsRemote({ ssh, conn, signal })
      : await probeMysqlEventsLocal(conn, { signal });
    dumpOptions.includeEvents = events.includeEvents;
    if (events.warning) warnings.push(events.warning);
    const probe = await probeMysql(conn, run, signal);
    dumpOptions.gtidPurgedOff = probe.gtidPurgedOff;
    warnings.push(...probe.warnings);
    before = probe.counts;
  }
  if (before?.tables === 0) {
    warnings.push(`WARNING: database ${conn.database} has no tables; this backup holds no data.`);
  }
  return {
    dumpOptions,
    warnings,
    counts: before,
    finish: async () => {
      // The dump already landed: nothing here may fail the run.
      const after = before ? await count().catch(() => null) : null;
      return before && after ? formatObjectCounts(minObjectCounts(before, after)) : '';
    },
  };
}

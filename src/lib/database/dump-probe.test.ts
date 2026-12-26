import { describe, expect, test } from 'bun:test';
import { buildDumpArgv, type DatabaseCommandRunner, type DatabaseConnection } from './index';
import { mysqlGrantGaps, probeDatabaseDump, supportsGtidPurgedOption } from './dump-probe';
import { formatObjectCounts, minObjectCounts, parseObjectCounts } from './object-counts';

const MYSQL_CLIENT = 'mysqldump  Ver 8.0.46 for Linux on x86_64 (MySQL Community Server - GPL)';
const MARIADB_CLIENT = 'mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB, for debian-linux-gnu (x86_64)';

const mysql: DatabaseConnection = {
  engine: 'mysql',
  client: 'docker',
  container: 'db',
  user: 'backup',
  password: 'pw',
  database: 'shop',
};

/** Fake client: `rows` answers the big query, the rest is derived from it. */
function runner(options: {
  client?: string;
  rows?: string[];
  counts?: string[];
  roles?: string;
  roleGrants?: string[];
  fail?: boolean;
}): DatabaseCommandRunner {
  const counts = [...(options.counts ?? [])];
  return async (build) => {
    if (options.fail) throw new Error('no such container');
    const command = build('/tmp/pw');
    const ok = (lines: string[]) => ({ stdout: lines.join('\n'), stderr: '', code: 0 });
    if (command.includes('--version')) return ok([options.client ?? MYSQL_CLIENT]);
    if (command.includes('CURRENT_ROLE()')) return ok([`role\t${options.roles ?? 'NONE'}`]);
    if (command.includes('SHOW GRANTS FOR')) return ok(options.roleGrants ?? []);
    if (command.includes('SHOW GRANTS')) return ok(options.rows ?? []);
    return ok([counts.shift() ?? '']);
  };
}

/** The events check of a docker client fails here: no such container. */
async function probe(run: DatabaseCommandRunner, conn = mysql) {
  const events = { execCommand: async () => ({ code: 0, signal: null, stdout: '/tmp/lazybackup-dbpw-x\n', stderr: '' }), putFile: async () => {} };
  return probeDatabaseDump({ conn, ssh: events as never, run });
}

const FULL = 'GRANT ALL PRIVILEGES ON `shop`.* TO `backup`@`%`';
const GLOBAL_ROUTINE = 'GRANT SHOW_ROUTINE ON *.* TO `backup`@`%`';

describe('dump flags', () => {
  test('--set-gtid-purged=OFF only for clients that know it', () => {
    expect(supportsGtidPurgedOption(MYSQL_CLIENT)).toBe(true);
    expect(supportsGtidPurgedOption('mysqldump  Ver 10.13 Distrib 5.7.44, for Linux (x86_64)')).toBe(true);
    expect(supportsGtidPurgedOption('mysqldump  Ver 10.13 Distrib 5.5.62, for Linux (x86_64)')).toBe(false);
    expect(supportsGtidPurgedOption(MARIADB_CLIENT)).toBe(false);
    expect(supportsGtidPurgedOption('')).toBe(false);
    expect(buildDumpArgv(mysql, { gtidPurgedOff: true })).toContain('--set-gtid-purged=OFF');
    expect(buildDumpArgv(mysql, {}).join(' ')).not.toContain('gtid');
  });

  test('the probe sets events and GTID flags for the dump', async () => {
    const result = await probe(runner({ rows: ['version\t8.0.46', FULL, GLOBAL_ROUTINE] }));
    expect(result.dumpOptions).toEqual({ includeEvents: true, gtidPurgedOff: true });
    expect(result.warnings).toEqual([]);
  });
});

describe('what a dump leaves out', () => {
  test('grant gaps', () => {
    const none = { triggers: false, routines: false };
    expect(mysqlGrantGaps(['GRANT ALL PRIVILEGES ON *.* TO `root`@`%`'], 'shop')).toEqual(none);
    expect(mysqlGrantGaps([FULL], 'shop')).toEqual(none);
    expect(mysqlGrantGaps([FULL], 'other')).toEqual({ triggers: true, routines: true });
    expect(
      mysqlGrantGaps(['GRANT SELECT, LOCK TABLES, SHOW VIEW ON `shop`.* TO `b`@`%`'], 'shop')
    ).toEqual({ triggers: true, routines: true });
    expect(
      mysqlGrantGaps(
        ['GRANT SELECT, TRIGGER ON `sh%`.* TO `b`@`%`', 'GRANT SELECT ON `mysql`.`proc` TO `b`@`%`'],
        'shop'
      )
    ).toEqual(none);
    // `\_` is a literal underscore.
    expect(mysqlGrantGaps(['GRANT ALL PRIVILEGES ON `a\\_b`.* TO `b`@`%`'], 'a_b')).toEqual(none);
    expect(mysqlGrantGaps(['GRANT ALL PRIVILEGES ON `a\\_b`.* TO `b`@`%`'], 'axb').triggers).toBe(
      true
    );
  });

  test('hidden triggers and routines become one warning each', async () => {
    const { warnings } = await probe(
      runner({ rows: ['version\t8.0.46', 'GRANT SELECT ON `shop`.* TO `backup`@`%`'] })
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^WARNING: triggers .*GRANT TRIGGER ON `shop`\.\*/);
    expect(warnings[1]).toMatch(/^WARNING: stored procedures and functions .*SHOW_ROUTINE/);
    for (const warning of warnings) expect(warning).not.toContain('\n');
  });

  test('privileges that come from an active role count', async () => {
    const { warnings } = await probe(
      runner({
        rows: ['version\t8.0.46', 'GRANT USAGE ON *.* TO `backup`@`%`', 'GRANT `r`@`%` TO `backup`@`%`'],
        roles: '`r`@`%`',
        roleGrants: ['GRANT TRIGGER ON `shop`.* TO `backup`@`%`', GLOBAL_ROUTINE],
      })
    );
    expect(warnings).toEqual([]);
  });

  test('system-versioned tables warn about their history', async () => {
    const { warnings } = await probe(
      runner({ client: MARIADB_CLIENT, rows: ['version\t11.4.2-MariaDB', FULL, 'versioned\t2'] })
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^WARNING: 2 system-versioned table\(s\)/);
  });

  test("MariaDB's client on MySQL with generated columns fails the backup", async () => {
    const rows = ['version\t8.0.46', FULL, 'versioned\t0', 'generated\t3'];
    await expect(probe(runner({ client: MARIADB_CLIENT, rows }))).rejects.toThrow(
      /3 table\(s\) with generated columns/
    );
    // The same tables with MySQL's own client, or on MariaDB, are fine.
    expect((await probe(runner({ rows }))).warnings).toEqual([]);
    expect(
      (
        await probe(
          runner({ client: MARIADB_CLIENT, rows: ['version\t11.4.2-MariaDB', ...rows.slice(1)] })
        )
      ).warnings
    ).toEqual([]);
  });

  test('a probe that cannot run never fails the backup', async () => {
    const result = await probe(runner({ fail: true }));
    expect(result.dumpOptions.gtidPurgedOff).toBe(false);
    expect(await result.finish()).toBe('');
    const pg = await probeDatabaseDump({
      conn: { ...mysql, engine: 'postgres' },
      run: runner({ fail: true }),
    });
    expect(pg.warnings).toEqual([]);
    expect(await pg.finish()).toBe('');
  });
});

describe('object counts', () => {
  test('logs the lower count of before and after the dump', async () => {
    const pg = await probeDatabaseDump({
      conn: { ...mysql, engine: 'postgres' },
      run: runner({ counts: ['counts|5|1|0|2|0', 'counts|4|3|0|2|0'] }),
    });
    expect(await pg.finish()).toBe(
      'Database objects at backup: tables=4 views=1 routines=0 triggers=2 events=0'
    );
  });

  test('warns about a database without tables', async () => {
    const pg = await probeDatabaseDump({
      conn: { ...mysql, engine: 'postgres' },
      run: runner({ counts: ['counts|0|0|0|0|0'] }),
    });
    expect(pg.warnings.join()).toContain('has no tables');
  });

  test('round-trips through a run log', () => {
    const counts = { tables: 3, views: 1, routines: 2, triggers: 1, events: 0 };
    expect(parseObjectCounts(`a\n${formatObjectCounts(counts)}\nb`)).toEqual(counts);
    expect(parseObjectCounts('Packed size: 3 bytes')).toBeNull();
    expect(minObjectCounts(counts, { ...counts, tables: 1 }).tables).toBe(1);
  });
});

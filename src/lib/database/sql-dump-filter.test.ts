import { describe, expect, test } from 'bun:test';
import { Readable } from 'stream';
import { gzipSync } from 'zlib';
import type { RestoreArtifactInput } from '@/lib/backup/restore-input';
import { analyzeSqlDump, createRestoreSqlFilter, type SqlDialect } from './sql-dump-filter';

/** Run the restore filter with every chunk size, so no token depends on a boundary. */
async function filter(
  dialect: SqlDialect,
  sql: string,
  options: { attachedIndexes?: Set<string>; prefix?: string; suffix?: string } = {}
): Promise<string> {
  const bytes = Buffer.from(sql);
  const results = new Set<string>();
  for (const size of [1, 2, 3, 7, 64, bytes.length + 1]) {
    const chunks: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
    const out: Buffer[] = [];
    for await (const chunk of Readable.from(chunks).pipe(
      createRestoreSqlFilter({ dialect, ...options })
    )) {
      out.push(chunk as Buffer);
    }
    results.add(Buffer.concat(out).toString());
  }
  expect(results.size).toBe(1);
  return [...results][0]!;
}

function dump(sql: string | Buffer): RestoreArtifactInput {
  return {
    kind: 'stream',
    label: 'dump.sql.gz',
    rawSize: null,
    size: null,
    open: () => Readable.from([gzipSync(sql)]),
  } as RestoreArtifactInput;
}

describe('PostgreSQL restore filter', () => {
  test('drops SET transaction_timeout as a statement and keeps the same text in data', async () => {
    const data = [
      'CREATE TABLE public.notes (body text);',
      'COPY public.notes (body) FROM stdin;',
      'SET transaction_timeout = 0;',
      'BEGIN;',
      'COMMIT;',
      "it's; a \"row\" with $$ and -- and /*",
      '\\\\.',
      '\\.',
      '',
      "INSERT INTO public.notes VALUES ('line one",
      'SET transaction_timeout = 0;',
      'COMMIT;',
      "last');",
      'CREATE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $_$',
      'BEGIN',
      '  PERFORM 1;',
      'COMMIT;',
      'SET transaction_timeout = 0;',
      'END;',
      '$_$;',
      '',
    ].join('\n');
    expect(
      await filter('postgres', `SET statement_timeout = 0;\nSET transaction_timeout = 0;\n${data}`)
    ).toBe(`SET statement_timeout = 0;\n\n${data}`);
  });

  test('drops the BEGIN/COMMIT that pg_dump puts around large objects', async () => {
    const out = await filter(
      'postgres',
      "SELECT pg_catalog.lo_create('1');\nBEGIN;\n\nSELECT pg_catalog.lo_open('1', 131072);\nCOMMIT;\nSELECT 2;\n"
    );
    expect(out).not.toContain('BEGIN;');
    expect(out).not.toContain('COMMIT;');
    expect(out).toContain('lo_open');
    expect(out).toContain('SELECT 2;');
  });

  test('keeps BEGIN ATOMIC function bodies and rules with several statements', async () => {
    const sql = [
      'CREATE FUNCTION public.g() RETURNS integer LANGUAGE sql',
      '    BEGIN ATOMIC',
      ' SELECT 1;',
      'END;',
      "CREATE RULE r AS ON INSERT TO public.t DO ALSO ( INSERT INTO public.a VALUES (';');",
      ' INSERT INTO public.b VALUES (2); );',
      "SELECT E'it\\'s; ', 'back\\', U&'x';",
      '',
    ].join('\n');
    expect(await filter('postgres', sql)).toBe(sql);
  });

  test('skips drops of indexes and constraints attached to a partitioned parent', async () => {
    const sql = [
      'ALTER TABLE IF EXISTS ONLY public.p1 DROP CONSTRAINT IF EXISTS p1_pkey;',
      'ALTER TABLE IF EXISTS ONLY public.p DROP CONSTRAINT IF EXISTS p_pkey;',
      'DROP INDEX IF EXISTS public.p1_v_idx;',
      'DROP INDEX IF EXISTS public.other_idx;',
      'ALTER INDEX public.p_pkey ATTACH PARTITION public.p1_pkey;',
      'ALTER INDEX public.p_v ATTACH PARTITION public.p1_v_idx;',
      '',
    ].join('\n');
    const { attachedIndexes } = await analyzeSqlDump(dump(sql), 'postgres');
    expect([...attachedIndexes]).toEqual(['public.p1_pkey', 'public.p1_v_idx']);
    const out = await filter('postgres', sql, { attachedIndexes });
    expect(out).not.toContain('DROP CONSTRAINT IF EXISTS p1_pkey');
    expect(out).not.toContain('DROP INDEX IF EXISTS public.p1_v_idx');
    expect(out).toContain('DROP CONSTRAINT IF EXISTS p_pkey');
    expect(out).toContain('DROP INDEX IF EXISTS public.other_idx');
  });

  test('writes the suffix only when the whole input was read', async () => {
    const options = { dialect: 'postgres' as const, prefix: 'BEGIN;\n', suffix: '\nCOMMIT;\n' };
    const whole = createRestoreSqlFilter(options);
    const out: string[] = [];
    whole.on('data', (chunk: Buffer) => out.push(chunk.toString()));
    whole.write('SELECT 1;\nSELECT');
    expect(whole.completed).toBe(false);
    expect(out.join('')).not.toContain('COMMIT');
    await new Promise<void>((resolve) => {
      whole.once('end', resolve);
      whole.end(' 2;\n');
    });
    expect(whole.completed).toBe(true);
    expect(out.join('')).toBe('BEGIN;\nSELECT 1;\nSELECT 2;\n\nCOMMIT;\n');
  });

  test('reports a dump cut in the middle of a table', async () => {
    const cut = 'COPY public.t (id) FROM stdin;\n1\n2\n';
    expect((await analyzeSqlDump(dump(cut), 'postgres')).unfinishedCopy).toBe(true);
    expect((await analyzeSqlDump(dump(`${cut}\\.\n`), 'postgres')).unfinishedCopy).toBe(false);
  });
});

describe('MySQL/MariaDB restore filter', () => {
  test('drops GTID and binary log settings, keeps the same text in rows', async () => {
    const rows =
      "INSERT INTO `t` VALUES (1,'SET @@SESSION.SQL_LOG_BIN= 0;\nSET @@GLOBAL.GTID_PURGED=1;\n'),(2,'it\\'s; \\\\');\n";
    const out = await filter(
      'mysql',
      [
        'SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;',
        'SET @@SESSION.SQL_LOG_BIN= 0;',
        "SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ 'aaaa-bbbb:1-9,",
        "cccc-dddd:1-4';",
        rows + 'SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;',
        '',
      ].join('\n')
    );
    expect(out.trim()).toBe(rows.trim());
  });

  test('removes every DEFINER form of a statement head and nothing else', async () => {
    const sql = [
      '/*!50001 CREATE ALGORITHM=UNDEFINED */',
      '/*!50013 DEFINER=`root`@`%` SQL SECURITY DEFINER */',
      '/*!50001 VIEW `v` AS select 1 */;',
      'DELIMITER ;;',
      '/*!50003 CREATE*/ /*!50017 DEFINER=`we``ird`@`localhost`*/ /*!50003 TRIGGER `trg` BEFORE INSERT ON `t` FOR EACH ROW BEGIN',
      "  SET NEW.v = 'DEFINER=`x`@`y`';",
      'END */;;',
      'CREATE DEFINER=`root`@`localhost` PROCEDURE `p`()',
      'BEGIN',
      "  SELECT 'CREATE DEFINER=`a`@`b`'; -- CREATE DEFINER=`a`@`b`",
      'END ;;',
      '/*!50106 CREATE*/ /*!50117 DEFINER=`root`@`localhost`*/ /*!50106 EVENT `ev` ON SCHEDULE EVERY 1 DAY DO DELETE FROM t */ ;;',
      'DELIMITER ;',
      "INSERT INTO `t` VALUES ('\n/*!50017 DEFINER=`root`@`localhost`*/\nCREATE DEFINER=`root`@`%` VIEW');",
      '',
    ].join('\n');
    const out = await filter('mysql', sql);
    expect(out).toBe(
      sql
        .replace('DEFINER=`root`@`%` SQL SECURITY', 'SQL SECURITY')
        .replace('DEFINER=`we``ird`@`localhost`*/', '*/')
        .replace('CREATE DEFINER=`root`@`localhost` PROCEDURE', 'CREATE PROCEDURE')
        .replace('50117 DEFINER=`root`@`localhost`*/', '50117 */')
    );
  });

  test('honours the sql_mode a routine is dumped under', async () => {
    const sql = [
      "/*!50003 SET sql_mode              = 'NO_BACKSLASH_ESCAPES' */ ;",
      "INSERT INTO `t` VALUES ('ends with \\');",
      'SET @@SESSION.SQL_LOG_BIN= 0;',
      'SELECT 1;',
      '',
    ].join('\n');
    expect(await filter('mysql', sql)).not.toContain('SQL_LOG_BIN');
  });

  test('a huge INSERT passes through without being held', async () => {
    const row = `INSERT INTO \`t\` VALUES ('${'x'.repeat(5 * 1024 * 1024)}');\n`;
    const { maxStatementBytes, rawBytes } = await analyzeSqlDump(dump(row), 'mysql');
    expect(maxStatementBytes).toBe(row.length - 1);
    expect(rawBytes).toBe(row.length);
    const stream = createRestoreSqlFilter({ dialect: 'mysql' });
    let received = 0;
    let first = 0;
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length;
    });
    for (let at = 0; at < row.length; at += 65_536) {
      stream.write(row.slice(at, at + 65_536));
      if (at === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        first = received;
      }
    }
    expect(first).toBeGreaterThan(0);
    await new Promise<void>((resolve) => {
      stream.once('end', resolve);
      stream.end();
    });
    expect(received).toBe(row.length);
  });

  test('finds rows dumped with values for generated columns', async () => {
    const table =
      'CREATE TABLE `g` (\n  `a` int,\n  `b` int GENERATED ALWAYS AS (`a` + 1) STORED\n);\n';
    const bad = await analyzeSqlDump(dump(`${table}INSERT INTO \`g\` VALUES (1,2);\n`), 'mysql');
    expect(bad.generatedColumnInserts).toEqual(['g']);
    const good = await analyzeSqlDump(
      dump(`${table}INSERT INTO \`g\` (\`a\`) VALUES (1);\n`),
      'mysql'
    );
    expect(good.generatedColumnInserts).toEqual([]);
  });
});

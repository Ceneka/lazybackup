import { describe, expect, test } from 'bun:test';
import {
  buildDatabaseListCommand,
  parseDatabaseListOutput,
  type DatabaseConnection,
} from './index';
import { databaseListProbeSchema } from '@/lib/backup/database-probe-schema';

const postgresNative: DatabaseConnection = {
  engine: 'postgres',
  client: 'native',
  container: null,
  host: '127.0.0.1',
  port: 5432,
  user: 'app',
  password: 'secret-value',
  database: '',
};

const mysqlDocker: DatabaseConnection = {
  engine: 'mysql',
  client: 'docker',
  container: 'db',
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  password: 'secret-value',
  database: '',
};

describe('database list command', () => {
  test('PostgreSQL connects to the postgres maintenance database', () => {
    const cmd = buildDatabaseListCommand(postgresNative);
    expect(cmd).toContain('psql');
    expect(cmd).toContain('-d postgres');
    expect(cmd).toContain('SELECT datname FROM pg_database');
    expect(cmd).toContain('ORDER BY datname');
    expect(cmd).not.toContain('secret-value');
  });

  test('MySQL runs SHOW DATABASES without a target database', () => {
    const cmd = buildDatabaseListCommand(mysqlDocker);
    expect(cmd).toContain('docker exec');
    expect(cmd).toContain("'db'");
    expect(cmd).toContain('mysql');
    expect(cmd).toContain('SHOW DATABASES');
    expect(cmd).not.toContain('secret-value');
  });

  test('password files are passed without putting the password in argv', () => {
    const pg = buildDatabaseListCommand(postgresNative, {
      passwordFile: '/tmp/lazybackup-dbpw-x/pw',
    });
    expect(pg).toContain("PGPASSFILE='/tmp/lazybackup-dbpw-x/pw'");
    const mysql = buildDatabaseListCommand(
      { ...postgresNative, engine: 'mysql', port: 3306, client: 'native' },
      { passwordFile: '/tmp/lazybackup-dbpw-x/pw' }
    );
    expect(mysql).toContain("--defaults-extra-file='/tmp/lazybackup-dbpw-x/pw'");
    expect(mysql).not.toContain('secret-value');
  });
});

describe('database list output parsing', () => {
  test('splits lines and hides system databases', () => {
    expect(
      parseDatabaseListOutput(
        'postgres\napp\ninformation_schema\nmysql\nperformance_schema\nsys\ntemplate0\ntemplate1\n'
      )
    ).toEqual(['app', 'postgres']);
  });
});

describe('database list probe schema', () => {
  test('does not require a database name and rejects SQLite', () => {
    const parsed = databaseListProbeSchema.parse({
      sourceKind: 'local',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      dbHost: ' 127.0.0.1 ',
    });
    expect(parsed.dbHost).toBe('127.0.0.1');
    expect(parsed.sourceKind).toBe('local');
    expect(
      databaseListProbeSchema.safeParse({
        dbEngine: 'sqlite',
        dbClient: 'native',
        dbUser: 'app',
      }).success
    ).toBe(false);
  });
});

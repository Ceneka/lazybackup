import { describe, expect, test } from 'bun:test';
import {
  cleanRestoreDatabaseTarget,
  databaseTargetIsRetarget,
  resolveRestoreDatabaseConnection,
  validateRestoreDatabaseOptions,
} from './database-restore-target';

describe('validateRestoreDatabaseOptions', () => {
  test('allows Postgres/MySQL/MariaDB and drops blank fields and passwords', () => {
    for (const engine of ['postgres', 'mysql', 'mariadb']) {
      expect(
        validateRestoreDatabaseOptions({
          sourceType: 'database',
          engine,
          target: { host: ' db2 ', user: ' app2 ', password: '' },
          createDatabase: true,
          defaults: { dbClient: 'native', dbUser: 'app' },
        })
      ).toEqual({ host: 'db2', user: 'app2' });
    }
  });

  test('rejects other source types and SQLite with 400', () => {
    for (const input of [
      { sourceType: 'path', engine: 'postgres' },
      { sourceType: 'docker_volume', engine: 'mysql' },
      { sourceType: 'git_repo', engine: 'mariadb' },
      { sourceType: 'database', engine: 'sqlite' },
    ]) {
      for (const extra of [
        { target: { host: 'db2' } },
        { createDatabase: true },
      ]) {
        expect(() =>
          validateRestoreDatabaseOptions({
            ...input,
            ...extra,
            defaults: { dbClient: 'native', dbUser: 'app' },
          })
        ).toThrow(/only supported for/);
      }
    }
  });

  test('rejects an invalid container, control characters and a docker client without container', () => {
    expect(() =>
      validateRestoreDatabaseOptions({
        sourceType: 'database',
        engine: 'postgres',
        target: { client: 'docker', container: 'bad name', user: 'app' },
        defaults: {},
      })
    ).toThrow(/Invalid Docker container name/);
    expect(() =>
      validateRestoreDatabaseOptions({
        sourceType: 'database',
        engine: 'postgres',
        target: { user: 'a\nb' },
        defaults: {},
      })
    ).toThrow(/Invalid database user/);
    expect(() =>
      validateRestoreDatabaseOptions({
        sourceType: 'database',
        engine: 'postgres',
        target: { password: 'a\r\nb' },
        defaults: {},
      })
    ).toThrow(/password contains invalid characters/);
    expect(() =>
      validateRestoreDatabaseOptions({
        sourceType: 'database',
        engine: 'postgres',
        target: { client: 'docker', user: 'app' },
        defaults: { dbClient: 'native', dbContainer: null },
      })
    ).toThrow(/Container name is required/);
    expect(
      validateRestoreDatabaseOptions({
        sourceType: 'database',
        engine: 'postgres',
        target: { client: 'docker', user: 'app' },
        defaults: { dbClient: 'docker', dbContainer: 'db' },
      })
    ).toEqual({ client: 'docker', user: 'app' });
  });

  test('an empty target object is treated as omitted', () => {
    expect(cleanRestoreDatabaseTarget({ password: '' })).toBeUndefined();
    expect(
      validateRestoreDatabaseOptions({
        sourceType: 'path',
        engine: 'postgres',
        target: {},
      })
    ).toBeUndefined();
  });
});

describe('databaseTargetIsRetarget', () => {
  const origin = {
    dbClient: 'native',
    dbContainer: null,
    dbHost: '127.0.0.1',
    dbUser: 'app',
  };

  test('same host/client/user/container is not a retarget', () => {
    expect(databaseTargetIsRetarget(undefined, origin)).toBe(false);
    expect(
      databaseTargetIsRetarget(
        { client: 'native', host: '127.0.0.1', user: 'app', port: 5433 },
        origin
      )
    ).toBe(false);
    expect(
      databaseTargetIsRetarget(
        {
          client: 'docker',
          container: 'db',
          host: '127.0.0.1',
          user: 'app',
        },
        { ...origin, dbClient: 'docker', dbContainer: 'db' }
      )
    ).toBe(false);
  });

  test('another host, client, container or user is a retarget', () => {
    expect(databaseTargetIsRetarget({ host: '10.0.0.5' }, origin)).toBe(true);
    expect(databaseTargetIsRetarget({ client: 'docker', container: 'db' }, origin)).toBe(
      true
    );
    expect(
      databaseTargetIsRetarget(
        { container: 'other' },
        { ...origin, dbClient: 'docker', dbContainer: 'db' }
      )
    ).toBe(true);
    expect(databaseTargetIsRetarget({ user: 'newuser' }, origin)).toBe(true);
  });
});

describe('resolveRestoreDatabaseConnection', () => {
  const base = {
    dbEngine: 'postgres',
    dbClient: 'native',
    dbContainer: null,
    dbHost: '127.0.0.1',
    dbPort: 5432,
    dbUser: 'app',
    dbPassword: 'saved-secret',
  };

  test('overrides only the fields present and keeps the saved password on empty', () => {
    expect(
      resolveRestoreDatabaseConnection({
        connection: base,
        target: { host: 'db2', user: 'app2', port: 5433, password: '' },
      })
    ).toEqual({
      ...base,
      dbHost: 'db2',
      dbPort: 5433,
      dbUser: 'app2',
      dbPassword: 'saved-secret',
    });
    expect(
      resolveRestoreDatabaseConnection({
        connection: base,
        target: { password: 'new-secret', client: 'docker', container: 'pg' },
      })
    ).toEqual({
      ...base,
      dbClient: 'docker',
      dbContainer: 'pg',
      dbPassword: 'new-secret',
    });
  });

  test('rejects createDatabase for SQLite', () => {
    expect(() =>
      resolveRestoreDatabaseConnection({
        connection: { ...base, dbEngine: 'sqlite' },
        createDatabase: true,
      })
    ).toThrow(/only supported for Postgres, MySQL and MariaDB/);
  });
});

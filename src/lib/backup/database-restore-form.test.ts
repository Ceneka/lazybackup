import { describe, expect, test } from 'bun:test';
import {
  databaseConnectionFormIssue,
  databaseDefaultsFromEntry,
  databaseTargetFromForm,
  defaultCreateDatabase,
  initialDatabaseConnectionForm,
} from './database-restore-form';
import { databaseTargetIsRetarget } from './database-restore-target';

const defaults = {
  engine: 'postgres',
  client: 'native',
  container: null,
  host: '127.0.0.1',
  port: 5432,
  user: 'app',
};

describe('database restore form helpers', () => {
  test('initial form prefills everything except the password', () => {
    expect(initialDatabaseConnectionForm(defaults)).toEqual({
      client: 'native',
      container: '',
      host: '127.0.0.1',
      port: '5432',
      user: 'app',
      password: '',
    });
    const defaultPortForm = initialDatabaseConnectionForm({
      engine: 'mysql',
      client: 'native',
      host: '127.0.0.1',
      port: null,
      user: 'root',
    });
    expect(defaultPortForm.port).toBe('3306');
    expect(
      databaseTargetFromForm({
        form: defaultPortForm,
        defaults: {
          engine: 'mysql',
          client: 'native',
          host: '127.0.0.1',
          port: null,
          user: 'root',
        },
      })
    ).toBeUndefined();
    const form = databaseDefaultsFromEntry({
      restoreDefaults: { databaseConnection: defaults },
      backupConfig: { dbHost: 'other' },
    });
    expect(form.host).toBe('127.0.0.1');
    expect(
      databaseDefaultsFromEntry({
        backupConfig: { dbEngine: 'mysql', dbHost: 'db.internal', dbUser: 'root' },
      }).host
    ).toBe('db.internal');
  });

  test('unchanged form sends no override; changed host/user/password/port does', () => {
    const form = initialDatabaseConnectionForm(defaults);
    expect(databaseTargetFromForm({ form, defaults })).toBeUndefined();
    expect(
      databaseTargetFromForm({ form: { ...form, host: 'db2' }, defaults })
    ).toEqual({
      client: 'native',
      host: 'db2',
      port: 5432,
      user: 'app',
    });
    expect(
      databaseTargetFromForm({
        form: { ...form, password: 'new' },
        defaults,
      })
    ).toMatchObject({ password: 'new', user: 'app' });
    const portOnly = databaseTargetFromForm({
      form: { ...form, port: '5433' },
      defaults,
    });
    expect(portOnly?.port).toBe(5433);
    expect(
      databaseTargetIsRetarget(portOnly, {
        dbClient: defaults.client,
        dbContainer: defaults.container,
        dbHost: defaults.host,
        dbUser: defaults.user,
      })
    ).toBe(false);
  });

  test('docker client requires a container and valid port', () => {
    const form = initialDatabaseConnectionForm({
      ...defaults,
      client: 'docker',
      container: null,
    });
    expect(databaseConnectionFormIssue(form)).toContain('Container name');
    expect(
      databaseConnectionFormIssue({ ...form, container: 'pg', port: '70000' })
    ).toContain('Port');
    expect(
      databaseConnectionFormIssue({ ...form, container: 'pg', port: '5433' })
    ).toBeNull();
  });

  test('create database defaults on when the name or host differs', () => {
    expect(
      defaultCreateDatabase({
        targetName: 'app_restore_20261231',
        originalTarget: 'app',
        hostChanged: false,
      })
    ).toBe(true);
    expect(
      defaultCreateDatabase({
        targetName: 'app',
        originalTarget: 'app',
        hostChanged: true,
      })
    ).toBe(true);
    expect(
      defaultCreateDatabase({
        targetName: 'app',
        originalTarget: 'app',
        hostChanged: false,
      })
    ).toBe(false);
  });
});

import { describe, expect, test } from 'bun:test';
import { applyContainerDbHintsToForm, type DbHintFormFields } from './db-hints-apply';
import type { ContainerDatabaseHints } from './containers';

const base: DbHintFormFields = {
  dbEngine: 'postgres',
  dbUser: '',
  dbPassword: '',
  sourcePath: '',
  dbHost: '127.0.0.1',
  dbPort: '',
};

const hints: ContainerDatabaseHints = {
  container: 'app-db',
  engine: 'postgres',
  user: 'app',
  password: 'secret',
  database: 'appdb',
  host: 'db.internal',
  port: 5433,
  found: true,
};

describe('applyContainerDbHintsToForm', () => {
  test('fills every untouched field, including recipe defaults', () => {
    const { next, changed } = applyContainerDbHintsToForm(
      { ...base, sourcePath: 'postgres', dbUser: 'postgres' },
      hints,
      new Set()
    );
    expect(next).toEqual({
      dbEngine: 'postgres',
      dbUser: 'app',
      dbPassword: 'secret',
      sourcePath: 'appdb',
      dbHost: 'db.internal',
      dbPort: '5433',
    });
    expect(changed).toContain('sourcePath');
    expect(changed).toContain('dbUser');
    expect(changed).toContain('dbHost');
    expect(changed).not.toContain('dbEngine');
  });

  test('keeps fields the operator edited', () => {
    const { next, changed } = applyContainerDbHintsToForm(
      {
        ...base,
        dbEngine: 'mysql',
        dbUser: 'typed-user',
      },
      hints,
      new Set(['dbEngine', 'dbUser'])
    );
    expect(next.dbEngine).toBe('mysql');
    expect(next.dbUser).toBe('typed-user');
    expect(next.sourcePath).toBe('appdb');
    expect(next.dbPassword).toBe('secret');
    expect(changed).not.toContain('dbEngine');
    expect(changed).not.toContain('dbUser');
  });

  test('replaces a preset engine and host that the operator did not edit', () => {
    const { next, changed } = applyContainerDbHintsToForm(
      { ...base, dbEngine: 'postgres', dbHost: '127.0.0.1' },
      { ...hints, engine: 'mysql', host: 'mysql.internal' },
      new Set()
    );
    expect(next.dbEngine).toBe('mysql');
    expect(next.dbHost).toBe('mysql.internal');
    expect(changed).toContain('dbEngine');
    expect(changed).toContain('dbHost');
  });

  test('leaves fields alone when the container has no hint for them', () => {
    const { next, changed } = applyContainerDbHintsToForm(
      { ...base, sourcePath: 'typed_db', dbUser: 'keep' },
      { container: 'x', engine: 'postgres', found: true },
      new Set()
    );
    expect(next.sourcePath).toBe('typed_db');
    expect(next.dbUser).toBe('keep');
    expect(next.dbHost).toBe('127.0.0.1');
    expect(changed).toEqual([]);
  });

  test('does not mutate the input object', () => {
    const current = { ...base };
    applyContainerDbHintsToForm(current, hints, new Set());
    expect(current).toEqual(base);
  });
});

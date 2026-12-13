import { afterAll, describe, expect, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  applySqliteRuntimePragmas,
  isLocalFileDatabaseUrl,
  readSqliteRuntimePragmas,
  SQLITE_BUSY_TIMEOUT_MS,
} from './pragmas';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-pragmas-'));

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('isLocalFileDatabaseUrl', () => {
  test('accepts local SQLite files and bare paths', () => {
    expect(isLocalFileDatabaseUrl('file:./data.db')).toBe(true);
    expect(isLocalFileDatabaseUrl('file:/app/data/data.db')).toBe(true);
    expect(isLocalFileDatabaseUrl('file:///app/data/data.db')).toBe(true);
    expect(isLocalFileDatabaseUrl('/var/lib/lazybackup/data.db')).toBe(true);
  });

  test('rejects in-memory and remote databases', () => {
    expect(isLocalFileDatabaseUrl(':memory:')).toBe(false);
    expect(isLocalFileDatabaseUrl('file::memory:')).toBe(false);
    expect(isLocalFileDatabaseUrl('file::memory:?cache=shared')).toBe(false);
    expect(isLocalFileDatabaseUrl('libsql://example.turso.io')).toBe(false);
    expect(isLocalFileDatabaseUrl('https://example.turso.io')).toBe(false);
    expect(isLocalFileDatabaseUrl('wss://example.turso.io')).toBe(false);
  });
});

describe('applySqliteRuntimePragmas', () => {
  test('switches a file database to WAL with a busy timeout and NORMAL sync', async () => {
    const dbPath = path.join(dir, 'pragmas.db');
    const client = createClient({
      url: `file:${dbPath}`,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    const db = drizzle(client);
    try {
      expect(
        await readSqliteRuntimePragmas((query) => db.run(query))
      ).toEqual({
        journalMode: 'delete',
        busyTimeout: SQLITE_BUSY_TIMEOUT_MS,
        synchronous: 2,
      });

      const applied = await applySqliteRuntimePragmas(
        (query) => db.run(query),
        `file:${dbPath}`
      );
      expect(applied).toEqual({ applied: true, journalMode: 'wal' });
      expect(
        await readSqliteRuntimePragmas((query) => db.run(query))
      ).toEqual({
        journalMode: 'wal',
        busyTimeout: SQLITE_BUSY_TIMEOUT_MS,
        synchronous: 1,
      });
    } finally {
      client.close();
    }
  });

  test('the client factory timeout reaches every connection it opens', async () => {
    // `busy_timeout` is per connection; libsql's `timeout` option is what makes
    // every pooled connection start with it instead of failing instantly.
    const client = createClient({
      url: `file:${path.join(dir, 'timeout.db')}`,
      timeout: 4321,
    });
    const db = drizzle(client);
    try {
      const busy = await db.run('PRAGMA busy_timeout');
      expect(Number(busy.rows[0]?.timeout)).toBe(4321);
    } finally {
      client.close();
    }
  });

  test('leaves in-memory databases alone', async () => {
    const client = createClient({ url: 'file::memory:' });
    const db = drizzle(client);
    try {
      const applied = await applySqliteRuntimePragmas(
        (query) => db.run(query),
        'file::memory:'
      );
      expect(applied).toEqual({ applied: false, journalMode: null });
      const pragmas = await readSqliteRuntimePragmas((query) => db.run(query));
      expect(pragmas.journalMode).toBe('memory');
    } finally {
      client.close();
    }
  });

  test('does not touch remote libsql URLs', async () => {
    let called = false;
    const applied = await applySqliteRuntimePragmas(async () => {
      called = true;
      return { rows: [] };
    }, 'libsql://example.turso.io');
    expect(applied.applied).toBe(false);
    expect(called).toBe(false);
  });
});

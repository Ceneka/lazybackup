import { afterEach, expect, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { backfillRunWarnings } from './backfill-run-warnings';

let client: Client | null = null;
afterEach(() => {
  client?.close();
  client = null;
});

test('marks the successful runs that have no value yet, once', async () => {
  client = createClient({ url: ':memory:' });
  const db = drizzle(client);
  await client.execute(
    'CREATE TABLE backup_history (id text, status text, log_output text, has_warnings integer)'
  );
  const rows: [string, string, string | null, number | null][] = [
    ['clean', 'success', 'Size: 12 bytes', null],
    ['no-log', 'success', null, null],
    ['warned', 'success', 'a\nWARNING: 1 file(s) vanished\nb', null],
    ['retention', 'success', 'Retention failed: EACCES', null],
    ['only-the-word', 'success', 'docs/warning.txt', null],
    ['failed', 'failed', 'WARNING: x', null],
    ['already-set', 'success', 'WARNING: x', 0],
  ];
  for (const args of rows) {
    await client.execute({ sql: 'INSERT INTO backup_history VALUES (?, ?, ?, ?)', args });
  }
  const values = async () =>
    Object.fromEntries(
      (await client!.execute('SELECT id, has_warnings FROM backup_history')).rows.map((row) => [
        row.id,
        row.has_warnings,
      ])
    );
  const expected = {
    clean: 0,
    'no-log': 0,
    warned: 1,
    retention: 1,
    'only-the-word': 0,
    failed: null,
    'already-set': 0,
  };
  await backfillRunWarnings((query) => db.run(query));
  expect(await values()).toEqual(expected);
  await backfillRunWarnings((query) => db.run(query));
  expect(await values()).toEqual(expected);
});

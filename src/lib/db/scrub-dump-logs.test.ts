import { afterEach, describe, expect, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { SCRUBBED_LOG_NOTE, scrubDumpDataFromLogs } from './scrub-dump-logs';

let client: Client | null = null;
afterEach(() => {
  client?.close();
  client = null;
});

async function setup() {
  client = createClient({ url: ':memory:' });
  const db = drizzle(client);
  await client.execute('CREATE TABLE backup_configs (id text, source_type text)');
  await client.execute(
    'CREATE TABLE backup_history (id text, config_id text, config_snapshot text, log_output text)'
  );
  await client.execute("INSERT INTO backup_configs VALUES ('db', 'database'), ('dir', 'path')");
  const add = (id: string, configId: string, snapshot: string | null, log: string | null) =>
    client!.execute({
      sql: 'INSERT INTO backup_history VALUES (?, ?, ?, ?)',
      args: [id, configId, snapshot, log],
    });
  const log = async (id: string) =>
    (await client!.execute({ sql: 'SELECT log_output FROM backup_history WHERE id = ?', args: [id] }))
      .rows[0]!.log_output;
  return { add, log, scrub: () => scrubDumpDataFromLogs((query) => db.run(query)) };
}

describe('scrubDumpDataFromLogs', () => {
  test('removes dump data from database logs only, and is idempotent', async () => {
    const { add, log, scrub } = await setup();
    const leaked = 'Packed size: 10 bytes\n--- dump stdout ---\nCOPY users\nsecret-hash\n\u001f\ufffd\u0000tail';
    const dbSnapshot = JSON.stringify({ sourceType: 'database' });
    await add('leaked', 'db', dbSnapshot, leaked);
    await add('legacy', 'db', null, leaked);
    await add('bad-json', 'db', '{oops', leaked);
    await add('capped', 'db', dbSnapshot, '…[truncated 900000 characters]\nsecret-hash\u0000binary');
    await add('clean', 'db', dbSnapshot, 'Database Dump Backup\nPacked size: 10 bytes');
    await add('none', 'db', dbSnapshot, null);
    await add('dir-capped', 'dir', JSON.stringify({ sourceType: 'path' }), '…[truncated 5 characters]\nrsync');

    await scrub();
    await scrub();

    for (const id of ['leaked', 'legacy', 'bad-json']) {
      expect(await log(id)).toBe(`Packed size: 10 bytes\n${SCRUBBED_LOG_NOTE}`);
    }
    expect(await log('capped')).toBe(SCRUBBED_LOG_NOTE);
    expect(await log('clean')).toBe('Database Dump Backup\nPacked size: 10 bytes');
    expect(await log('none')).toBeNull();
    expect(await log('dir-capped')).toBe('…[truncated 5 characters]\nrsync');
  });
});

/**
 * Deleting a backup config (REST route and MCP) removes its dedup catalog
 * under both names: `<id>.ndjson.gz` (v3) and the v0.9.1 (v2) `<id>.json.gz`,
 * for the config and its linked copies. Real DB: this file mocks `@/lib/db`
 * with its own client and restores it afterwards.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as dbSchema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-catalog-delete-'));
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;

const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { DELETE } = await import('@/app/api/backups/[id]/route');
const { deleteBackupOp } = await import('@/lib/mcp/operations');

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

const catalogDir = path.join(root, 'cache', 'dedup-catalog');

async function insertConfig(id: string, copyOf?: string): Promise<void> {
  await db.insert(dbSchema.backupConfigs).values({
    id,
    name: id,
    sourcePath: '/srv/data',
    destinationPath: `/backups/${id}`,
    schedule: '0 0 * * *',
    copyOfConfigId: copyOf ?? null,
  });
}

async function seedCatalogs(ids: string[]): Promise<void> {
  await fs.mkdir(catalogDir, { recursive: true });
  for (const id of ids) {
    await fs.writeFile(path.join(catalogDir, `${id}.ndjson.gz`), 'v3');
    await fs.writeFile(path.join(catalogDir, `${id}.json.gz`), 'v2');
  }
}

describe('config delete removes dedup catalogs (both names)', () => {
  test('REST DELETE /api/backups/:id', async () => {
    await insertConfig('cfg-route');
    await insertConfig('cfg-route-copy', 'cfg-route');
    await insertConfig('cfg-other');
    await seedCatalogs(['cfg-route', 'cfg-route-copy', 'cfg-other']);
    const response = await DELETE(
      new Request('http://localhost/api/backups/cfg-route', { method: 'DELETE' }) as never,
      { params: Promise.resolve({ id: 'cfg-route' }) }
    );
    expect(response.status).toBeLessThan(300);
    expect((await fs.readdir(catalogDir)).sort()).toEqual([
      'cfg-other.json.gz',
      'cfg-other.ndjson.gz',
    ]);
  });

  test('MCP delete_backup', async () => {
    await insertConfig('cfg-mcp');
    await insertConfig('cfg-mcp-copy', 'cfg-mcp');
    await seedCatalogs(['cfg-mcp', 'cfg-mcp-copy']);
    const result = await deleteBackupOp(
      { canWrite: true, canRemoteExec: true, via: 'session' },
      'cfg-mcp',
      true
    );
    expect((result as { isError?: boolean }).isError).not.toBe(true);
    const remaining = (await fs.readdir(catalogDir)).filter((name) => name.startsWith('cfg-mcp'));
    expect(remaining).toEqual([]);
  });
});

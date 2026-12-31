import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-bulk-routes-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const realDbModule = { ...(await import('@/lib/db')) };
const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { POST } = await import('./route');
const { backupConfigs } = schema;
const { NextRequest } = await import('next/server');

afterAll(async () => {
  mock.module('@/lib/db', () => realDbModule);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  await runMigration();
});

function postRequest(body: unknown) {
  return new NextRequest('http://localhost/api/backups/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function volumeTemplate(base: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Volumes',
    sourceKind: 'local',
    sourceType: 'docker_volume',
    sourcePath: 'placeholder',
    destinationKind: 'local',
    destinationPath: base,
    schedule: '0 2 * * *',
    enabled: false,
    ...overrides,
  };
}

function databaseTemplate(base: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Databases',
    sourceKind: 'local',
    sourceType: 'database',
    sourcePath: 'placeholder',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: '127.0.0.1',
    dbUser: 'app',
    destinationKind: 'local',
    destinationPath: base,
    schedule: '0 2 * * *',
    enabled: false,
    ...overrides,
  };
}

describe('POST /api/backups/bulk', () => {
  test('creates one ordinary backup per volume with names and slugged destinations', async () => {
    const response = await POST(
      postRequest({
        template: volumeTemplate('/backups/vols'),
        items: [{ volumeName: 'app_data' }, { volumeName: 'uploads' }],
      })
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      count: number;
      created: Array<Record<string, unknown>>;
    };
    expect(body.count).toBe(2);
    expect(body.created.map((c) => c.name)).toEqual([
      'Volumes - app_data',
      'Volumes - uploads',
    ]);
    expect(body.created.map((c) => c.sourcePath)).toEqual([
      'app_data',
      'uploads',
    ]);
    expect(body.created.map((c) => c.destinationPath)).toEqual([
      '/backups/vols/app-data',
      '/backups/vols/uploads',
    ]);
    expect(body.created.every((c) => c.sourceType === 'docker_volume')).toBe(
      true
    );
    // Same defaults as a single create (dedup on for a volume on local).
    expect(body.created.every((c) => c.enableDedup === true)).toBe(true);

    const rows = await testDb.select().from(backupConfigs);
    expect(rows.some((row) => row.sourcePath === 'app_data')).toBe(true);
    expect(rows.some((row) => row.sourcePath === 'uploads')).toBe(true);
  });

  test('an empty template name uses just the item name', async () => {
    const response = await POST(
      postRequest({
        template: volumeTemplate('/backups/noname', { name: '' }),
        items: [{ volumeName: 'cache' }],
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      created: Array<Record<string, unknown>>;
    };
    expect(body.created[0]!.name).toBe('cache');
    expect(body.created[0]!.destinationPath).toBe('/backups/noname/cache');
  });

  test('creates independent database backups for PostgreSQL/MySQL/MariaDB', async () => {
    const response = await POST(
      postRequest({
        template: databaseTemplate('/backups/databases'),
        items: [{ databaseName: 'shop' }, { databaseName: 'blog' }],
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      count: number;
      created: Array<Record<string, unknown>>;
    };
    expect(body.count).toBe(2);
    expect(body.created.map((c) => c.sourcePath)).toEqual(['shop', 'blog']);
    expect(body.created.map((c) => c.destinationPath)).toEqual([
      '/backups/databases/shop',
      '/backups/databases/blog',
    ]);
  });

  test('invalid item names the item and inserts nothing', async () => {
    const before = await testDb.select().from(backupConfigs);
    const response = await POST(
      postRequest({
        template: volumeTemplate('/backups/invalid-items'),
        items: [{ volumeName: 'good_vol' }, { volumeName: 'bad name' }],
      })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Item 2 (volume "bad name")');
    const after = await testDb.select().from(backupConfigs);
    expect(after.length).toBe(before.length);
  });

  test('existing destination and colliding slugs get -2, -3 suffixes', async () => {
    const id = 'existing-app-data';
    await testDb.insert(backupConfigs).values({
      id,
      name: 'Existing app data',
      sourceKind: 'local',
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
      destinationKind: 'local',
      destinationPath: '/backups/collide/app-data',
      schedule: '0 2 * * *',
      enabled: false,
    });

    const response = await POST(
      postRequest({
        template: volumeTemplate('/backups/collide'),
        items: [{ volumeName: 'app_data' }, { volumeName: 'app.data' }],
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      created: Array<Record<string, unknown>>;
    };
    expect(body.created.map((c) => c.destinationPath)).toEqual([
      '/backups/collide/app-data-2',
      '/backups/collide/app-data-3',
    ]);
  });

  test('item shape errors name the item', async () => {
    const response = await POST(
      postRequest({
        template: volumeTemplate('/backups/item-shape'),
        items: [{ volumeName: 'app_data', databaseName: 'shop' }],
      })
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain(
      'Item 1:'
    );
  });

  test('refuses linked copy templates and SQLite databases', async () => {
    const copyResponse = await POST(
      postRequest({
        template: volumeTemplate('/backups/copy', { copyOfConfigId: 'parent-1' }),
        items: [{ volumeName: 'app_data' }],
      })
    );
    expect(copyResponse.status).toBe(400);
    expect(((await copyResponse.json()) as { error: string }).error).toMatch(
      /Linked copies cannot be created in bulk/
    );

    const sqliteResponse = await POST(
      postRequest({
        template: databaseTemplate('/backups/sqlite', {
          dbEngine: 'sqlite',
          sourcePath: '/data/app.db',
        }),
        items: [{ databaseName: 'shop' }],
      })
    );
    expect(sqliteResponse.status).toBe(400);
    expect(((await sqliteResponse.json()) as { error: string }).error).toMatch(
      /not SQLite/
    );
  });
});

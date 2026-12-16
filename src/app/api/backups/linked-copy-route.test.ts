import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-copy-routes-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { POST } = await import('./route');
const { PUT } = await import('./[id]/route');
const { backupConfigs } = schema;
const { NextRequest } = await import('next/server');

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  await runMigration();
});

function postRequest(body: unknown) {
  return new NextRequest('http://localhost/api/backups', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function putRequest(id: string, body: unknown) {
  return new NextRequest(`http://localhost/api/backups/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function insertParent(overrides: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const id = `parent-${Math.random().toString(36).slice(2, 8)}`;
  await testDb.insert(backupConfigs).values({
    id,
    name: `Parent ${id}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/www',
    destinationKind: 'local',
    destinationPath: `/backups/${id}`,
    schedule: '0 2 * * *',
    enabled: true,
    ...overrides,
  });
  return id;
}

const copyBody = (parentId: string, overrides: Record<string, unknown> = {}) => ({
  name: 'Offsite copy',
  copyOfConfigId: parentId,
  // No source fields and no schedule: the API must fill placeholders.
  destinationKind: 'local',
  destinationPath: `/backups/copy-${parentId}`,
  enabled: true,
  enableEncryption: false,
  deleteExtraneous: false,
  enableVersioning: false,
  enableFileRetention: false,
  ...overrides,
});

describe('POST /api/backups linked copies', () => {
  test('creates a copy with destination/retention fields only', async () => {
    const parentId = await insertParent();
    const response = await POST(postRequest(copyBody(parentId)));

    expect(response.status).toBe(201);
    const created = (await response.json()) as Record<string, unknown>;
    expect(created.copyOfConfigId).toBe(parentId);
    expect(created.sourceKind).toBe('local');
    expect(created.sourceType).toBe('path');
    expect(created.sourcePath).toBe('linked-copy');
    expect(created.schedule).toBe('0 0 1 1 *');
    expect(created.destinationPath).toBe(`/backups/copy-${parentId}`);
  });

  test('rejects a copy that lands on the parent destination', async () => {
    const parentId = await insertParent();
    const parent = await testDb.query.backupConfigs.findFirst({
      where: (rows, { eq }) => eq(rows.id, parentId),
    });
    const response = await POST(
      postRequest(
        copyBody(parentId, { destinationPath: parent!.destinationPath })
      )
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      details?: Array<{ message: string }>;
    };
    expect(body.details?.some((issue) => /must differ/.test(issue.message))).toBe(
      true
    );
  });

  test('rejects chains (parent is already a copy)', async () => {
    const parentId = await insertParent();
    const copyId = await insertParent({ copyOfConfigId: parentId });
    const response = await POST(postRequest(copyBody(copyId)));

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      details?: Array<{ message: string }>;
    };
    expect(body.details?.some((issue) => /chain/i.test(issue.message))).toBe(true);
  });

  test('rejects a Bro Space peer as parent', async () => {
    const parentId = await insertParent({
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      destinationPath: 'folders/web',
    });
    const response = await POST(postRequest(copyBody(parentId)));

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      details?: Array<{ message: string }>;
    };
    expect(body.details?.some((issue) => /Bro Space/.test(issue.message))).toBe(
      true
    );
  });

  test('create accepts enableDedup and returns it', async () => {
    const parentId = await insertParent();
    const response = await POST(
      postRequest(copyBody(parentId, { enableDedup: true }))
    );
    expect(response.status).toBe(201);
    const created = (await response.json()) as Record<string, unknown>;
    expect(created.enableDedup).toBe(true);
  });
});

describe('PUT /api/backups/:id linked copies', () => {
  test('copyOfConfigId cannot be changed after creation', async () => {
    const parentId = await insertParent();
    const otherParentId = await insertParent();
    const created = await POST(postRequest(copyBody(parentId)));
    const copy = (await created.json()) as { id: string };

    const response = await PUT(
      putRequest(copy.id, { copyOfConfigId: otherParentId }),
      { params: Promise.resolve({ id: copy.id }) }
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      details?: Array<{ message: string }>;
    };
    expect(
      body.details?.some((issue) => /cannot be changed/.test(issue.message))
    ).toBe(true);
  });

  test('REST create accepts enableDedup and a partial PUT keeps it', async () => {
    const createdResponse = await POST(
      postRequest({
        name: 'Dedup web',
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: '/srv/www',
        destinationKind: 'local',
        destinationPath: `/backups/dedup-web-${Date.now()}`,
        schedule: '0 2 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      })
    );
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as {
      id: string;
      enableDedup?: boolean;
    };
    expect(created.enableDedup).toBe(true);

    const updatedResponse = await PUT(
      putRequest(created.id, { name: 'Renamed dedup web' }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(updatedResponse.status).toBe(200);
    const updated = (await updatedResponse.json()) as {
      name?: string;
      enableDedup?: boolean;
    };
    expect(updated.name).toBe('Renamed dedup web');
    expect(updated.enableDedup).toBe(true);
  });

  test('a partial PUT keeps the stored enableDedup', async () => {
    const parentId = await insertParent();
    const created = await POST(
      postRequest(copyBody(parentId, { enableDedup: true }))
    );
    const copy = (await created.json()) as { id: string; enableDedup?: boolean };
    expect(copy.enableDedup).toBe(true);

    const response = await PUT(
      putRequest(copy.id, { name: 'Renamed copy' }),
      { params: Promise.resolve({ id: copy.id }) }
    );
    expect(response.status).toBe(200);
    const updated = (await response.json()) as {
      name?: string;
      enableDedup?: boolean;
    };
    expect(updated.name).toBe('Renamed copy');
    expect(updated.enableDedup).toBe(true);
  });

  test('B4 PUT enableDedup forces deleteExtraneous off and disabling keeps it off', async () => {
    const parentId = await insertParent({
      deleteExtraneous: true,
      enableDedup: false,
    });
    const enabledResponse = await PUT(
      putRequest(parentId, { enableDedup: true }),
      { params: Promise.resolve({ id: parentId }) }
    );
    expect(enabledResponse.status).toBe(200);
    const enabled = (await enabledResponse.json()) as {
      enableDedup?: boolean;
      deleteExtraneous?: boolean;
    };
    expect(enabled.enableDedup).toBe(true);
    expect(enabled.deleteExtraneous).toBe(false);

    const disabledResponse = await PUT(
      putRequest(parentId, { enableDedup: false }),
      { params: Promise.resolve({ id: parentId }) }
    );
    expect(disabledResponse.status).toBe(200);
    const disabled = (await disabledResponse.json()) as {
      enableDedup?: boolean;
      deleteExtraneous?: boolean;
    };
    expect(disabled.enableDedup).toBe(false);
    expect(disabled.deleteExtraneous).toBe(false);
  });

  test('a parent with copies cannot move to a Bro Space destination', async () => {
    const parentId = await insertParent();
    const created = await POST(postRequest(copyBody(parentId)));
    expect(created.status).toBe(201);

    const response = await PUT(
      putRequest(parentId, {
        destinationKind: 'peer',
        destinationPeerId: 'peer-1',
        destinationPath: 'folders/web',
      }),
      { params: Promise.resolve({ id: parentId }) }
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      details?: Array<{ message: string }>;
    };
    expect(
      body.details?.some((issue) => /linked copies/.test(issue.message))
    ).toBe(true);
  });
});

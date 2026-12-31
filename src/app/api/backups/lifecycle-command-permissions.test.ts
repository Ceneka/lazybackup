import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-lifecycle-hooks-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
const { POST } = await import('./route');
const { PUT } = await import('./[id]/route');
const { createApiToken } = await import('@/lib/auth/api-tokens');
const { NextRequest } = await import('next/server');
const { backupConfigs, settings } = schema;

let noExecToken = '';
let execToken = '';

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  await runMigration();
  // Lock the instance so Bearer permission checks apply (any hash enables auth).
  await testDb.insert(settings).values({ id: 'auth', key: 'appPasswordHash', value: 'x' });
  noExecToken = (await createApiToken('no-exec', [])).plaintext;
  execToken = (await createApiToken('exec', ['remote_exec'])).plaintext;
});

const baseConfig = (overrides: Record<string, unknown> = {}) => ({
  name: 'Agent backup',
  sourceKind: 'local',
  sourceType: 'path',
  sourcePath: '/backups/src',
  destinationKind: 'local',
  destinationPath: '/backups/lifecycle-hooks-test',
  schedule: '0 3 * * *',
  enabled: false,
  ...overrides,
});

function request(
  method: 'POST' | 'PUT',
  url: string,
  token: string,
  body: unknown
) {
  return new NextRequest(url, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

async function insertConfig(overrides: Record<string, unknown> = {}) {
  const id = `cfg-${Math.random().toString(36).slice(2, 8)}`;
  await testDb.insert(backupConfigs).values({
    id,
    name: 'Existing backup',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/backups/src',
    destinationKind: 'local',
    destinationPath: `/backups/${id}`,
    schedule: '0 3 * * *',
    enabled: false,
    ...overrides,
  });
  return id;
}

describe('POST /api/backups lifecycle command permissions', () => {
  test('a token without remote_exec cannot set postBackupCommands', async () => {
    const response = await POST(
      request('POST', 'http://localhost/api/backups', noExecToken, baseConfig({
        postBackupCommands: 'docker restart app',
      }))
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/remote_exec/);
  });

  test('a token without remote_exec cannot set onFailureCommands', async () => {
    const response = await POST(
      request('POST', 'http://localhost/api/backups', noExecToken, baseConfig({
        onFailureCommands: '/opt/notify.sh',
      }))
    );

    expect(response.status).toBe(403);
  });

  test('a remote_exec token may set both hooks', async () => {
    const response = await POST(
      request('POST', 'http://localhost/api/backups', execToken, baseConfig({
        destinationPath: '/backups/lifecycle-hooks-exec',
        postBackupCommands: 'docker restart app',
        onFailureCommands: '/opt/notify.sh',
      }))
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.postBackupCommands).toBe('docker restart app');
    expect(body.onFailureCommands).toBe('/opt/notify.sh');
  });
});

describe('PUT /api/backups/:id lifecycle command permissions', () => {
  test('a token without remote_exec cannot add onFailureCommands', async () => {
    const id = await insertConfig();
    const response = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        onFailureCommands: '/opt/notify.sh',
      }),
      { params: Promise.resolve({ id }) }
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/remote_exec/);
  });

  test('clearing a hook does not need remote_exec', async () => {
    const id = await insertConfig({ postBackupCommands: 'docker restart app' });
    const response = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        postBackupCommands: null,
      }),
      { params: Promise.resolve({ id }) }
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.postBackupCommands).toBeNull();
  });

  test('moving a backup with stored hooks to another source host is denied', async () => {
    const id = await insertConfig({ onFailureCommands: '/opt/notify.sh' });
    await testDb.insert(schema.servers).values({
      id: 'srv-1',
      name: 'box',
      host: '10.0.0.5',
      port: 22,
      username: 'root',
      authType: 'key',
      privateKey: 'not-used',
      sshKeyId: null,
    });
    const response = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        sourceKind: 'server',
        serverId: 'srv-1',
      }),
      { params: Promise.resolve({ id }) }
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/remote_exec/);
  });
});

describe('stop containers require remote_exec', () => {
  test('creating a backup with stopContainers needs remote_exec', async () => {
    const denied = await POST(
      request('POST', 'http://localhost/api/backups', noExecToken, baseConfig({
        destinationPath: '/backups/stop-denied',
        stopContainers: ['app'],
      }))
    );
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toMatch(/remote_exec/);

    const allowed = await POST(
      request('POST', 'http://localhost/api/backups', execToken, baseConfig({
        name: 'Stop containers',
        destinationPath: '/backups/stop-allowed',
        stopContainers: [' app ', 'app'],
      }))
    );
    expect(allowed.status).toBe(201);
    const body = (await allowed.json()) as Record<string, unknown>;
    expect(body.stopContainers).toEqual(['app']);
    expect(body.stopVolumeContainers).toBe(false);
  });

  test('updating stop fields needs remote_exec; clearing does not', async () => {
    const id = await insertConfig({ stopContainers: ['app'] });
    const denied = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        stopContainers: ['app', 'db'],
      }),
      { params: Promise.resolve({ id }) }
    );
    expect(denied.status).toBe(403);

    const cleared = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        stopContainers: null,
      }),
      { params: Promise.resolve({ id }) }
    );
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as Record<string, unknown>).stopContainers).toBeNull();
  });

  test('moving a backup that stops containers to another source host is denied', async () => {
    const id = await insertConfig({ stopContainers: ['app'] });
    await testDb.insert(schema.servers).values({
      id: 'srv-stop-1',
      name: 'stop box',
      host: '10.0.0.6',
      port: 22,
      username: 'root',
      authType: 'key',
      privateKey: 'not-used',
      sshKeyId: null,
    });
    const response = await PUT(
      request('PUT', `http://localhost/api/backups/${id}`, noExecToken, {
        sourceKind: 'server',
        serverId: 'srv-stop-1',
      }),
      { params: Promise.resolve({ id }) }
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/remote_exec/);
  });
});

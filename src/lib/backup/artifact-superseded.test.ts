import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-artifact-superseded-'));
const client = createClient({ url: `file:${path.join(tmp, 'superseded.db')}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

await client.execute(`
  CREATE TABLE backup_history (
    id TEXT PRIMARY KEY NOT NULL,
    config_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'success',
    version_path TEXT,
    stopped_containers TEXT,
    artifact_path TEXT,
    artifact_removed INTEGER NOT NULL DEFAULT 0,
    artifact_removed_reason TEXT,
    config_snapshot TEXT,
    mailbox_pending INTEGER NOT NULL DEFAULT 0
  )
`);

const { ARTIFACT_REMOVED_BY_NEWER_RUN, markSupersededArtifacts } = await import(
  './artifact-retention'
);

const ARTIFACT = '/backups/cfg/app.sql.gz';

async function insertHistory(id: string, configId: string, artifactPath: string) {
  await client.execute({
    sql: 'INSERT INTO backup_history (id, config_id, artifact_path) VALUES (?, ?, ?)',
    args: [id, configId, artifactPath],
  });
}

async function row(id: string) {
  const result = await client.execute({
    sql: 'SELECT artifact_removed, artifact_removed_reason FROM backup_history WHERE id = ?',
    args: [id],
  });
  return result.rows[0];
}

beforeEach(async () => {
  await client.execute('DELETE FROM backup_history');
});

afterAll(async () => {
  client.close();
  await fs.rm(tmp, { recursive: true, force: true });
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

describe('markSupersededArtifacts', () => {
  test('flags older rows of the same config and artifact path', async () => {
    await insertHistory('old-run', 'cfg1', ARTIFACT);
    await insertHistory('new-run', 'cfg1', ARTIFACT);
    await insertHistory('other-cfg', 'cfg2', ARTIFACT);
    await insertHistory('other-path', 'cfg1', '/backups/cfg/other.sql.gz');

    const marked = await markSupersededArtifacts({
      configId: 'cfg1',
      artifactPath: ARTIFACT,
      currentHistoryId: 'new-run',
    });

    expect(marked).toBe(1);
    expect(await row('old-run')).toMatchObject({
      artifact_removed: 1,
      artifact_removed_reason: ARTIFACT_REMOVED_BY_NEWER_RUN,
    });
    expect(ARTIFACT_REMOVED_BY_NEWER_RUN).toBe('Replaced by a newer run');
    expect((await row('new-run'))?.artifact_removed).toBe(0);
    expect((await row('other-cfg'))?.artifact_removed).toBe(0);
    expect((await row('other-path'))?.artifact_removed).toBe(0);
  });

  test('is idempotent: an already removed row keeps its original reason', async () => {
    await client.execute({
      sql: "INSERT INTO backup_history (id, config_id, artifact_path, artifact_removed, artifact_removed_reason) VALUES ('old-run', 'cfg1', ?, 1, 'removed by retention')",
      args: [ARTIFACT],
    });
    await insertHistory('new-run', 'cfg1', ARTIFACT);

    const marked = await markSupersededArtifacts({
      configId: 'cfg1',
      artifactPath: ARTIFACT,
      currentHistoryId: 'new-run',
    });

    expect(marked).toBe(0);
    expect((await row('old-run'))?.artifact_removed_reason).toBe(
      'removed by retention'
    );
  });
});

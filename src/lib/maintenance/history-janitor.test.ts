import { afterEach, describe, expect, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { backupHistory, restoreRuns, verifyRuns } from '@/lib/db/schema';
import { sql } from 'drizzle-orm';
import { runMaintenancePass, type MaintenanceDatabase } from './history-janitor';
import { LOG_OUTPUT_TRIM_CHARS } from './plan';
import { HISTORY_KEEP_PER_BACKUP_KEY, HISTORY_RETENTION_DAYS_KEY } from './settings';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-01-31T12:00:00Z');

type TestDb = {
  dir: string;
  client: Client;
  database: MaintenanceDatabase;
};

const openDbs: TestDb[] = [];

async function makeDb(): Promise<TestDb> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-janitor-'));
  const client = createClient({ url: `file:${path.join(dir, 'data.db')}` });
  await client.executeMultiple(`
    CREATE TABLE backup_configs (
      id TEXT PRIMARY KEY NOT NULL,
      copy_of_config_id TEXT
    );
    CREATE TABLE backup_history (
      id TEXT PRIMARY KEY NOT NULL,
      config_id TEXT NOT NULL,
      start_time INTEGER NOT NULL,
      end_time INTEGER,
      status TEXT NOT NULL,
      log_output TEXT,
      version_path TEXT,
      stopped_containers TEXT,
      artifact_path TEXT,
      mailbox_pending INTEGER NOT NULL DEFAULT 0,
      artifact_removed INTEGER NOT NULL DEFAULT 0,
      config_snapshot TEXT
    );
    CREATE TABLE settings (
      id TEXT PRIMARY KEY NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE audit_log (
      id TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE restore_runs (
      id TEXT PRIMARY KEY NOT NULL,
      history_id TEXT,
      config_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      target_summary TEXT,
      start_time INTEGER NOT NULL,
      end_time INTEGER,
      status TEXT NOT NULL,
      error_message TEXT,
      log_output TEXT,
      triggered_by TEXT
    );
    CREATE TABLE verify_runs (
      id TEXT PRIMARY KEY NOT NULL,
      config_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      read_data INTEGER NOT NULL DEFAULT 0,
      start_time INTEGER NOT NULL,
      end_time INTEGER,
      status TEXT NOT NULL,
      result TEXT,
      error_message TEXT,
      log_output TEXT,
      triggered_by TEXT
    );
  `);
  const database = drizzle(client, { schema }) as MaintenanceDatabase;
  const db = { dir, client, database };
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    db.client.close();
    await fs.rm(db.dir, { recursive: true, force: true });
  }
});

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

async function insertConfig(database: MaintenanceDatabase, id: string, copyOf?: string) {
  await database.run(
    sql`insert into backup_configs (id, copy_of_config_id) values (${id}, ${copyOf ?? null})`
  )
}

async function insertHistory(
  database: MaintenanceDatabase,
  values: {
    id: string;
    configId: string;
    status?: 'running' | 'success' | 'failed';
    daysOld?: number;
    logOutput?: string | null;
    artifactPath?: string | null;
    artifactRemoved?: boolean;
    mailboxPending?: boolean;
    configSnapshot?: string | null;
    versionPath?: string | null;
  }
) {
  const startTime = daysAgo(values.daysOld ?? 60);
  const startSeconds = Math.floor(startTime.getTime() / 1000);
  const endSeconds = values.status === 'running' ? null : startSeconds + 60;
  await database.run(sql`
    insert into backup_history (
      id, config_id, start_time, end_time, status, log_output, artifact_path,
      mailbox_pending, artifact_removed, config_snapshot, version_path
    ) values (
      ${values.id}, ${values.configId}, ${startSeconds}, ${endSeconds},
      ${values.status ?? 'failed'}, ${values.logOutput ?? null},
      ${values.artifactPath ?? null}, ${values.mailboxPending ? 1 : 0},
      ${values.artifactRemoved ? 1 : 0}, ${values.configSnapshot ?? null},
      ${values.versionPath ?? null}
    )
  `)
}

async function insertRestoreRun(
  database: MaintenanceDatabase,
  values: {
    id: string;
    configId: string;
    status?: 'running' | 'success' | 'failed';
    daysOld?: number;
    logOutput?: string | null;
  }
) {
  const startTime = daysAgo(values.daysOld ?? 60);
  const startSeconds = Math.floor(startTime.getTime() / 1000);
  const endSeconds = values.status === 'running' ? null : startSeconds + 60;
  await database.run(sql`
    insert into restore_runs (
      id, config_id, source_type, start_time, end_time, status, log_output
    ) values (
      ${values.id}, ${values.configId}, ${'path'}, ${startSeconds}, ${endSeconds},
      ${values.status ?? 'failed'}, ${values.logOutput ?? null}
    )
  `)
}

async function insertVerifyRun(
  database: MaintenanceDatabase,
  values: {
    id: string;
    configId: string;
    kind?: 'verify' | 'repair' | 'restore_test';
    readData?: boolean;
    status?: 'running' | 'waiting' | 'ok' | 'problems' | 'failed' | 'unavailable';
    daysOld?: number;
  }
) {
  const startTime = daysAgo(values.daysOld ?? 10);
  const startSeconds = Math.floor(startTime.getTime() / 1000);
  const endSeconds =
    values.status === 'running' || values.status === 'waiting' ? null : startSeconds + 30;
  await database.run(sql`
    insert into verify_runs (
      id, config_id, kind, read_data, start_time, end_time, status
    ) values (
      ${values.id}, ${values.configId}, ${values.kind ?? 'verify'},
      ${values.readData ? 1 : 0}, ${startSeconds}, ${endSeconds},
      ${values.status ?? 'ok'}
    )
  `);
}

async function remainingVerifyIds(database: MaintenanceDatabase): Promise<string[]> {
  const rows = await database
    .select({ id: verifyRuns.id })
    .from(verifyRuns);
  return rows.map((row) => row.id).sort();
}

async function remainingIds(database: MaintenanceDatabase): Promise<string[]> {
  const rows = await database.select({ id: backupHistory.id }).from(backupHistory);
  return rows.map((row) => row.id).sort();
}

async function remainingRestoreIds(database: MaintenanceDatabase): Promise<string[]> {
  const rows = await database.select({ id: restoreRuns.id }).from(restoreRuns);
  return rows.map((row) => row.id).sort();
}

function pass(database: MaintenanceDatabase, retention: { retentionDays: number; keepPerBackup: number }) {
  return runMaintenancePass({ database, now: NOW, retention, vacuum: false, dedupCatalogDir: null, dedupIndexCacheDir: null });
}

describe('runMaintenancePass - history pruning safety', () => {
  test('deletes only old finished rows whose artifact is gone', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertHistory(database, { id: 'old-failed', configId: 'cfg-1' });
    await insertHistory(database, {
      id: 'old-success-removed',
      configId: 'cfg-1',
      status: 'success',
      artifactPath: '/backups/x.tar.gz',
      artifactRemoved: true,
    });
    await insertHistory(database, {
      id: 'old-success-live',
      configId: 'cfg-1',
      status: 'success',
      artifactPath: '/backups/live.tar.gz',
    });
    await insertHistory(database, {
      id: 'old-failed-with-artifact',
      configId: 'cfg-1',
      artifactPath: '/backups/kept.bin',
    });
    await insertHistory(database, { id: 'fresh-failed', configId: 'cfg-1', daysOld: 1 });

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 0 });

    expect(result.deletedHistoryRows).toBe(2);
    expect(result.checkpointed).toBe(true);
    expect(await remainingIds(database)).toEqual(
      ['fresh-failed', 'old-failed-with-artifact', 'old-success-live'].sort()
    );
  });

  test('never deletes running or mailbox-pending rows', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertHistory(database, { id: 'running', configId: 'cfg-1', status: 'running' });
    await insertHistory(database, { id: 'pending', configId: 'cfg-1', mailboxPending: true });
    await insertHistory(database, { id: 'plain-old', configId: 'cfg-1' });

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 0 });

    expect(result.deletedHistoryRows).toBe(1);
    expect(await remainingIds(database)).toEqual(['pending', 'running']);
  });

  test('keeps a failed run whose incomplete version folder is still there', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertHistory(database, {
      id: 'leftover',
      configId: 'cfg-1',
      versionPath: '/backups/site/2026-01-01_00-00-00',
    });
    await insertHistory(database, { id: 'plain-old', configId: 'cfg-1' });
    await pass(database, { retentionDays: 30, keepPerBackup: 0 });
    expect(await remainingIds(database)).toEqual(['leftover']);
  });

  test('always keeps the newest N runs per config', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    for (let index = 0; index < 6; index += 1) {
      await insertHistory(database, {
        id: `run-${index}`,
        configId: 'cfg-1',
        daysOld: 60 - index,
      });
    }

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 2 });

    // run-5 (newest) and run-4 are kept by rank; the rest are old + eligible.
    expect(await remainingIds(database)).toEqual(['run-4', 'run-5']);
    expect(result.deletedHistoryRows).toBe(4);
  });

  test('never deletes the parent run of a linked copy latest run', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'parent-cfg');
    await insertConfig(database, 'copy-cfg', 'parent-cfg');
    await insertHistory(database, { id: 'parent-run', configId: 'parent-cfg' });
    await insertHistory(database, {
      id: 'copy-run',
      configId: 'copy-cfg',
      status: 'success',
      artifactPath: '/backups/copy.tar.gz',
      configSnapshot: JSON.stringify({
        version: 1,
        sourcePath: '/srv/data',
        destinationPath: '/backups/copy',
        copyOfConfigId: 'parent-cfg',
        parentHistoryId: 'parent-run',
      }),
    });
    await insertHistory(database, { id: 'unrelated-old', configId: 'parent-cfg' });

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 0 });

    expect(result.deletedHistoryRows).toBe(1);
    expect(await remainingIds(database)).toEqual(
      ['copy-run', 'parent-run'].sort()
    );
  });

  test('retention 0 keeps every history row but still trims logs', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const oldLog = `start\n${'x'.repeat(LOG_OUTPUT_TRIM_CHARS + 2000)}`;
    await insertHistory(database, {
      id: 'old-failed',
      configId: 'cfg-1',
      daysOld: 400,
      logOutput: oldLog,
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.deletedHistoryRows).toBe(0);
    expect(result.trimmedLogs).toBe(1);
    expect(await remainingIds(database)).toEqual(['old-failed']);
  });

  test('deletes eligible rows in batches larger than one batch', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const total = 620;
    for (let index = 0; index < total; index += 1) {
      await insertHistory(database, {
        id: `run-${String(index).padStart(4, '0')}`,
        configId: 'cfg-1',
        daysOld: 60,
      });
    }

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 0 });

    expect(result.deletedHistoryRows).toBe(total);
    expect(await remainingIds(database)).toEqual([]);
    // 620 single inserts take more than the default 5 s on a slow disk.
  }, 30_000);

  test('reads the two maintenance settings from the settings table', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await database.run(sql`
      insert into settings (id, key, value) values
        (${'s1'}, ${HISTORY_RETENTION_DAYS_KEY}, ${'10'}),
        (${'s2'}, ${HISTORY_KEEP_PER_BACKUP_KEY}, ${'1'})
    `);    await insertHistory(database, { id: 'older', configId: 'cfg-1', daysOld: 40 });
    await insertHistory(database, { id: 'newer', configId: 'cfg-1', daysOld: 5 });
    await insertHistory(database, { id: 'fresh', configId: 'cfg-1', daysOld: 1 });

    const result = await runMaintenancePass({ database, now: NOW, vacuum: false, dedupCatalogDir: null, dedupIndexCacheDir: null });

    expect(result.retentionDays).toBe(10);
    expect(result.keepPerBackup).toBe(1);
    expect(result.deletedHistoryRows).toBe(1);
    expect(await remainingIds(database)).toEqual(['fresh', 'newer']);
  });
});

describe('runMaintenancePass - log trimming', () => {
  test('keeps the last 16K of logs older than 30 days with the truncation marker', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const tail = 'z'.repeat(LOG_OUTPUT_TRIM_CHARS);
    const log = `head\n${'a'.repeat(5000)}${tail}`;
    await insertHistory(database, {
      id: 'old',
      configId: 'cfg-1',
      daysOld: 60,
      logOutput: log,
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.trimmedLogs).toBe(1);
    const [row] = await database
      .select({ logOutput: backupHistory.logOutput })
      .from(backupHistory);
    expect(row.logOutput?.startsWith('…[truncated ')).toBe(true);
    expect(row.logOutput?.endsWith(tail)).toBe(true);
    expect(row.logOutput?.length).toBeLessThan(LOG_OUTPUT_TRIM_CHARS + 128);
    expect(row.logOutput?.length).toBeGreaterThan(LOG_OUTPUT_TRIM_CHARS);
  });

  test('does not trim fresh logs or short old logs', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const longTail = 'z'.repeat(LOG_OUTPUT_TRIM_CHARS + 1000);
    await insertHistory(database, {
      id: 'fresh-long',
      configId: 'cfg-1',
      daysOld: 1,
      logOutput: longTail,
    });
    await insertHistory(database, {
      id: 'old-short',
      configId: 'cfg-1',
      daysOld: 90,
      logOutput: 'short log',
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.trimmedLogs).toBe(0);
    const rows = await database
      .select({ id: backupHistory.id, logOutput: backupHistory.logOutput })
      .from(backupHistory);
    const byId = new Map(rows.map((row) => [row.id, row.logOutput]));
    expect(byId.get('fresh-long')).toBe(longTail);
    expect(byId.get('old-short')).toBe('short log');
  });

  test('does not loop on an already-trimmed log', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const trimmed = `…[truncated 500 characters]\n${'q'.repeat(LOG_OUTPUT_TRIM_CHARS)}`;
    await insertHistory(database, {
      id: 'already-trimmed',
      configId: 'cfg-1',
      daysOld: 90,
      logOutput: trimmed,
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });
    expect(result.trimmedLogs).toBe(0);
  });
});

describe('runMaintenancePass - restore runs', () => {
  test('prunes old finished restore runs beyond the keep floor', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertRestoreRun(database, { id: 'old-failed-1', configId: 'cfg-1', daysOld: 120 });
    await insertRestoreRun(database, { id: 'old-failed-2', configId: 'cfg-1', daysOld: 90 });
    await insertRestoreRun(database, { id: 'old-failed-3', configId: 'cfg-1', daysOld: 80 });
    await insertRestoreRun(database, { id: 'fresh-failed', configId: 'cfg-1', daysOld: 2 });

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 2 });

    expect(result.deletedRestoreRuns).toBe(2);
    expect(result.checkpointed).toBe(true);
    // newest two (fresh-failed, old-failed-3) survive by rank
    expect(await remainingRestoreIds(database)).toEqual(
      ['fresh-failed', 'old-failed-3'].sort()
    );
  });

  test('never deletes running restores or the latest successful restore per config', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertConfig(database, 'cfg-2');
    await insertRestoreRun(database, {
      id: 'success-older',
      configId: 'cfg-1',
      status: 'success',
      daysOld: 150,
    });
    await insertRestoreRun(database, {
      id: 'success-latest',
      configId: 'cfg-1',
      status: 'success',
      daysOld: 120,
    });
    await insertRestoreRun(database, { id: 'later-failed', configId: 'cfg-1', daysOld: 100 });
    await insertRestoreRun(database, {
      id: 'cfg2-success-latest',
      configId: 'cfg-2',
      status: 'success',
      daysOld: 130,
    });
    await insertRestoreRun(database, {
      id: 'running-old',
      configId: 'cfg-2',
      status: 'running',
      daysOld: 200,
    });

    const result = await pass(database, { retentionDays: 30, keepPerBackup: 0 });

    expect(result.deletedRestoreRuns).toBe(2);
    expect(await remainingRestoreIds(database)).toEqual(
      ['cfg2-success-latest', 'success-latest', 'running-old'].sort()
    );
  });

  test('retention 0 keeps every restore row', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertRestoreRun(database, { id: 'old', configId: 'cfg-1', daysOld: 400 });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.deletedRestoreRuns).toBe(0);
    expect(await remainingRestoreIds(database)).toEqual(['old']);
  });
});

describe('runMaintenancePass - restore log trimming', () => {
  test('keeps the last 16K of restore logs older than 30 days', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    const tail = 'r'.repeat(LOG_OUTPUT_TRIM_CHARS);
    await insertRestoreRun(database, {
      id: 'old-restore',
      configId: 'cfg-1',
      status: 'success',
      daysOld: 60,
      logOutput: `head\n${'b'.repeat(5000)}${tail}`,
    });
    await insertRestoreRun(database, {
      id: 'fresh-restore',
      configId: 'cfg-1',
      status: 'failed',
      daysOld: 1,
      logOutput: 'a'.repeat(LOG_OUTPUT_TRIM_CHARS + 500),
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.trimmedRestoreLogs).toBe(1);
    const rows = await database
      .select({ id: restoreRuns.id, logOutput: restoreRuns.logOutput })
      .from(restoreRuns);
    const byId = new Map(rows.map((row) => [row.id, row.logOutput]));
    const trimmed = byId.get('old-restore');
    expect(trimmed?.startsWith('…[truncated ')).toBe(true);
    expect(trimmed?.endsWith(tail)).toBe(true);
    expect(trimmed?.length).toBeGreaterThan(LOG_OUTPUT_TRIM_CHARS);
    expect(trimmed?.length).toBeLessThan(LOG_OUTPUT_TRIM_CHARS + 128);
    expect(byId.get('fresh-restore')?.length).toBe(LOG_OUTPUT_TRIM_CHARS + 500);
  });
});

describe('runMaintenancePass - audit log', () => {
  test('prunes audit rows older than 180 days', async () => {
    const { database } = await makeDb();
    await database.run(sql`
      insert into audit_log (id, created_at) values
        (${'old-audit'}, ${Math.floor(daysAgo(200).getTime() / 1000)}),
        (${'fresh-audit'}, ${Math.floor(daysAgo(10).getTime() / 1000)})
    `);

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });

    expect(result.deletedAuditRows).toBe(1);
    const rows = await database.select({ id: schema.auditLog.id }).from(schema.auditLog);
    expect(rows.map((row) => row.id)).toEqual(['fresh-audit']);
  });
});


describe('runMaintenancePass - verify runs', () => {
  test('keeps newest 20 finished rows plus latest verify and latest deep verify', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    for (let index = 0; index < 22; index += 1) {
      await insertVerifyRun(database, {
        id: `r-${String(index).padStart(2, '0')}`,
        configId: 'cfg-1',
        kind: 'repair',
        daysOld: 100 - index,
      });
    }
    // Older than the top 20 but still the latest finished verify and deep verify.
    await insertVerifyRun(database, {
      id: 'verify-old',
      configId: 'cfg-1',
      kind: 'verify',
      daysOld: 300,
    });
    await insertVerifyRun(database, {
      id: 'deep-old',
      configId: 'cfg-1',
      kind: 'verify',
      readData: true,
      daysOld: 400,
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });
    expect(result.deletedVerifyRuns).toBe(2);
    const remaining = await remainingVerifyIds(database);
    expect(remaining).toContain('deep-old');
    expect(remaining).toContain('verify-old');
    expect(remaining).toContain('r-21');
    expect(remaining).not.toContain('r-01');
    expect(remaining).not.toContain('r-00');
    expect(remaining).toHaveLength(22);
  });

  test('keeps the latest restore test and latest successful restore test per config', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    for (let index = 0; index < 22; index += 1) {
      await insertVerifyRun(database, {
        id: `rt-${String(index).padStart(2, '0')}`,
        configId: 'cfg-1',
        kind: 'restore_test',
        status: 'failed',
        daysOld: 100 - index,
      });
    }
    // Latest restore test failed, latest successful one is older than the top 20.
    await insertVerifyRun(database, {
      id: 'restore-latest-failed',
      configId: 'cfg-1',
      kind: 'restore_test',
      status: 'failed',
      daysOld: 1,
    });
    await insertVerifyRun(database, {
      id: 'restore-old-ok',
      configId: 'cfg-1',
      kind: 'restore_test',
      status: 'ok',
      daysOld: 300,
    });
    await insertVerifyRun(database, {
      id: 'restore-unavailable-old',
      configId: 'cfg-1',
      kind: 'restore_test',
      status: 'unavailable',
      daysOld: 500,
    });

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });
    const remaining = await remainingVerifyIds(database);
    expect(remaining).toContain('restore-latest-failed');
    expect(remaining).toContain('restore-old-ok');
    expect(remaining).not.toContain('restore-unavailable-old');
    expect(result.deletedVerifyRuns).toBeGreaterThan(0);
  });

  test('never deletes running or waiting rows', async () => {
    const { database } = await makeDb();
    await insertConfig(database, 'cfg-1');
    await insertVerifyRun(database, {
      id: 'running',
      configId: 'cfg-1',
      status: 'running',
      daysOld: 400,
    });
    await insertVerifyRun(database, {
      id: 'waiting',
      configId: 'cfg-1',
      status: 'waiting',
      daysOld: 400,
    });
    for (let index = 0; index < 22; index += 1) {
      await insertVerifyRun(database, {
        id: `v-${String(index).padStart(2, '0')}`,
        configId: 'cfg-1',
        daysOld: 100 - index,
      });
    }

    const result = await pass(database, { retentionDays: 0, keepPerBackup: 0 });
    const remaining = await remainingVerifyIds(database);
    expect(remaining).toContain('running');
    expect(remaining).toContain('waiting');
    expect(result.deletedVerifyRuns).toBe(2);
  });
});

describe('runMaintenancePass - orphan dedup catalogs', () => {
  test('removes catalogs whose config id no longer exists and keeps live ones', async () => {
    const { database, dir } = await makeDb();
    await insertConfig(database, 'cfg-keep');
    const catalogDir = path.join(dir, 'cache', 'dedup-catalog');
    await fs.mkdir(path.join(catalogDir, 'nested.json.gz'), { recursive: true });
    await fs.mkdir(path.join(catalogDir, 'nested.ndjson.gz'), { recursive: true });
    await fs.writeFile(path.join(catalogDir, 'cfg-keep.ndjson.gz'), 'keep');
    await fs.writeFile(path.join(catalogDir, 'cfg-keep.json.gz'), 'keep legacy');
    await fs.writeFile(path.join(catalogDir, 'cfg-gone.ndjson.gz'), 'orphan');
    await fs.writeFile(path.join(catalogDir, 'cfg-gone-legacy.json.gz'), 'orphan legacy');
    await fs.writeFile(path.join(catalogDir, 'notes.txt'), 'unrelated');
    // Temp files of interrupted writes: swept after 1 h, fresh ones kept.
    const staleTemp = '.cfg-keep.ndjson.gz.0123456789ab.tmp';
    const freshTemp = '.cfg-keep.ndjson.gz.ba9876543210.tmp';
    await fs.writeFile(path.join(catalogDir, staleTemp), 'partial');
    await fs.writeFile(path.join(catalogDir, freshTemp), 'partial');
    const twoHoursAgo = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(catalogDir, staleTemp), twoHoursAgo, twoHoursAgo);
    await fs.utimes(path.join(catalogDir, freshTemp), NOW, NOW);

    const result = await runMaintenancePass({
      database,
      now: NOW,
      vacuum: false,
      retention: { retentionDays: 0, keepPerBackup: 0 },
      dedupCatalogDir: catalogDir,
      dedupIndexCacheDir: null,
    });

    expect(result.deletedDedupCatalogs).toBe(3);
    expect((await fs.readdir(catalogDir)).sort()).toEqual([
      '.cfg-keep.ndjson.gz.ba9876543210.tmp',
      'cfg-keep.json.gz',
      'cfg-keep.ndjson.gz',
      'nested.json.gz',
      'nested.ndjson.gz',
      'notes.txt',
    ]);
  });

  test('missing catalog directory is a no-op', async () => {
    const { database, dir } = await makeDb();
    const result = await runMaintenancePass({
      database,
      now: NOW,
      vacuum: false,
      retention: { retentionDays: 0, keepPerBackup: 0 },
      dedupCatalogDir: path.join(dir, 'missing'),
      dedupIndexCacheDir: null,
    });
    expect(result.deletedDedupCatalogs).toBe(0);
  });
});

describe('runMaintenancePass - dedup index cache', () => {
  const HASH_A = 'a'.repeat(64);
  const HASH_B = 'b'.repeat(64);

  async function makeCacheDir(root: string, configId: string, hash: string, lastUsed: Date) {
    const dir = path.join(root, configId, hash);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${'c'.repeat(64)}.idx~10~tok`), 'x'.repeat(10));
    // Manifest chunk-id entries live in a subdir and age out with the destination dir.
    await fs.mkdir(path.join(dir, 'manifests'), { recursive: true });
    await fs.writeFile(path.join(dir, 'manifests', `${'d'.repeat(40)}~10~${'e'.repeat(20)}`), 'x');
    const marker = path.join(dir, '.last-used');
    await fs.writeFile(marker, '');
    await fs.utimes(marker, lastUsed, lastUsed);
    return dir;
  }

  test('removes orphan config dirs and destination dirs idle for more than 30 days', async () => {
    const { database, dir } = await makeDb();
    await insertConfig(database, 'cfg-live');
    const root = path.join(dir, 'cache', 'dedup-index');
    await makeCacheDir(root, 'cfg-live', HASH_A, new Date(NOW.getTime() - 2 * DAY_MS));
    await makeCacheDir(root, 'cfg-live', HASH_B, new Date(NOW.getTime() - 31 * DAY_MS));
    await makeCacheDir(root, 'cfg-gone', HASH_A, new Date(NOW.getTime() - DAY_MS));

    const result = await runMaintenancePass({
      database,
      now: NOW,
      vacuum: false,
      retention: { retentionDays: 0, keepPerBackup: 0 },
      dedupCatalogDir: null,
      dedupIndexCacheDir: root,
    });

    expect(result.deletedDedupIndexCaches).toBe(2);
    expect(await fs.readdir(root)).toEqual(['cfg-live']);
    expect(await fs.readdir(path.join(root, 'cfg-live'))).toEqual([HASH_A]);
    expect(await fs.readdir(path.join(root, 'cfg-live', HASH_A, 'manifests'))).toHaveLength(1);
  });

  test('DEDUP_INDEX_CACHE=off removes every cache dir; a missing root is a no-op', async () => {
    const { database, dir } = await makeDb();
    await insertConfig(database, 'cfg-live');
    const root = path.join(dir, 'cache', 'dedup-index');
    await makeCacheDir(root, 'cfg-live', HASH_A, NOW);
    const previous = process.env.DEDUP_INDEX_CACHE;
    process.env.DEDUP_INDEX_CACHE = 'off';
    try {
      const result = await runMaintenancePass({
        database,
        now: NOW,
        vacuum: false,
        retention: { retentionDays: 0, keepPerBackup: 0 },
        dedupCatalogDir: null,
        dedupIndexCacheDir: root,
      });
      expect(result.deletedDedupIndexCaches).toBe(1);
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.DEDUP_INDEX_CACHE;
      else process.env.DEDUP_INDEX_CACHE = previous;
    }
    const missing = await runMaintenancePass({
      database,
      now: NOW,
      vacuum: false,
      retention: { retentionDays: 0, keepPerBackup: 0 },
      dedupCatalogDir: null,
      dedupIndexCacheDir: path.join(dir, 'missing'),
    });
    expect(missing.deletedDedupIndexCaches).toBe(0);
  });
});

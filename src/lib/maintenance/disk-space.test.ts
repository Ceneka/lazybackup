import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { sql } from 'drizzle-orm';
import {
  buildDiskSpacePreflightWarning,
  diskSpaceInfo,
  diskSpaceLevel,
  formatLowDiskSpaceLine,
  isLowOnDiskSpace,
  lastSuccessfulRunSizeBytes,
  preflightThresholdBytes,
  type DiskStatfsFn,
  type MaintenanceDatabase,
} from './disk-space';

const GIB = 1024 * 1024 * 1024;

function statfsWith(freeBytes: number, totalBytes: number): DiskStatfsFn {
  return async () => ({
    bavail: freeBytes,
    bsize: 1,
    blocks: totalBytes,
  });
}

// A throwaway SQLite file so the preflight never touches the repo ./data.db.
let dbDir: string;
let dbClient: Client;
let database: MaintenanceDatabase;

beforeAll(async () => {
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-space-'));
  dbClient = createClient({ url: `file:${path.join(dbDir, 'data.db')}` });
  await dbClient.executeMultiple(`
    CREATE TABLE backup_history (
      id TEXT PRIMARY KEY NOT NULL,
      config_id TEXT NOT NULL,
      start_time INTEGER NOT NULL,
      status TEXT NOT NULL,
      total_size INTEGER
    );
  `);
  database = drizzle(dbClient, { schema }) as MaintenanceDatabase;
});

afterAll(async () => {
  dbClient.close();
  await fs.rm(dbDir, { recursive: true, force: true });
});

describe('diskSpaceLevel', () => {
  test('critical below 2% or 1 GiB', () => {
    expect(diskSpaceLevel(GIB - 1, 100 * GIB)).toBe('critical');
    expect(diskSpaceLevel(0.01 * 100 * GIB, 100 * GIB)).toBe('critical');
  });

  test('warn below 10% or 5 GiB', () => {
    expect(diskSpaceLevel(4 * GIB, 100 * GIB)).toBe('warn');
    expect(diskSpaceLevel(0.05 * 100 * GIB, 100 * GIB)).toBe('warn');
  });

  test('ok with plenty of room', () => {
    expect(diskSpaceLevel(50 * GIB, 100 * GIB)).toBe('ok');
    expect(diskSpaceLevel(6 * GIB, 20 * GIB)).toBe('ok');
  });

  test('unknown totals still apply the absolute thresholds', () => {
    expect(diskSpaceLevel(GIB - 1, 0)).toBe('critical');
    expect(diskSpaceLevel(4 * GIB, 0)).toBe('warn');
    expect(diskSpaceLevel(10 * GIB, 0)).toBe('ok');
  });
});

describe('preflight thresholds', () => {
  test('uses 1 GiB or twice the last run, whichever is bigger', () => {
    expect(preflightThresholdBytes(null)).toBe(GIB);
    expect(preflightThresholdBytes(0)).toBe(GIB);
    expect(preflightThresholdBytes(100 * 1024 * 1024)).toBe(GIB);
    expect(preflightThresholdBytes(3 * GIB)).toBe(6 * GIB);
  });

  test('isLowOnDiskSpace compares free bytes against the threshold', () => {
    expect(isLowOnDiskSpace(GIB - 1, null)).toBe(true);
    expect(isLowOnDiskSpace(GIB, null)).toBe(false);
    expect(isLowOnDiskSpace(5 * GIB, 3 * GIB)).toBe(true);
    expect(isLowOnDiskSpace(6 * GIB, 3 * GIB)).toBe(false);
  });

  test('formats one Low disk space line with the basis', () => {
    expect(
      formatLowDiskSpaceLine({ path: '/tmp', freeBytes: GIB / 2, lastSuccessBytes: 2 * GIB })
    ).toBe(
      'Low disk space: /tmp has 512 MB free, below 4 GB (2× the last successful run (2 GB)).'
    );
    expect(
      formatLowDiskSpaceLine({ path: '/tmp', freeBytes: GIB / 2, lastSuccessBytes: null })
    ).toContain('the 1 GB minimum reserve');
  });
});

describe('diskSpaceInfo (injected statfs)', () => {
  test('reports free and total bytes from the stat result', async () => {
    const info = await diskSpaceInfo(os.tmpdir(), statfsWith(1234, 9999));
    expect(info).not.toBeNull();
    expect(info!.freeBytes).toBe(1234);
    expect(info!.totalBytes).toBe(9999);
  });

  test('returns null when statfs throws', async () => {
    const failing: DiskStatfsFn = async () => {
      throw new Error('ENOSYS');
    };
    expect(await diskSpaceInfo(os.tmpdir(), failing)).toBeNull();
  });
});

describe('buildDiskSpacePreflightWarning', () => {
  test('warns for the temp dir and a local destination when space is tight', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-1', destinationKind: 'local', destinationPath: os.tmpdir() },
      { database, tmpDir: os.tmpdir(), statfn: statfsWith(GIB / 2, 100 * GIB) }
    );
    const lines = warning.split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.startsWith('Low disk space: ')).toBe(true);
    }
  });

  test('does not warn with enough space', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-1', destinationKind: 'local', destinationPath: os.tmpdir() },
      { database, tmpDir: os.tmpdir(), statfn: statfsWith(10 * GIB, 100 * GIB) }
    );
    expect(warning).toBe('');
  });

  test('only checks the temp dir for non-local destinations', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-1', destinationKind: 's3', destinationPath: 'prefix/' },
      { database, tmpDir: os.tmpdir(), statfn: statfsWith(GIB / 2, 100 * GIB) }
    );
    expect(warning.split('\n')).toHaveLength(1);
  });
});

describe('lastSuccessfulRunSizeBytes', () => {
  test('returns the totalSize of the most recent success', async () => {
    const now = Math.floor(Date.now() / 1000);
    await database.run(sql`
      insert into backup_history (id, config_id, start_time, status, total_size) values
        (${'h1'}, ${'cfg-1'}, ${now - 2 * 24 * 60 * 60}, ${'success'}, ${111}),
        (${'h2'}, ${'cfg-1'}, ${now - 24 * 60 * 60}, ${'success'}, ${222}),
        (${'h3'}, ${'cfg-1'}, ${now - 60}, ${'failed'}, ${999})
    `);

    expect(await lastSuccessfulRunSizeBytes('cfg-1', database)).toBe(222);
    expect(await lastSuccessfulRunSizeBytes('cfg-2', database)).toBeNull();
  });
});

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
  runDiskSpacePreflight,
  diskSpaceInfo,
  diskSpaceLevel,
  lastSuccessfulRunSizeBytes,
  lastSuccessfulRunSizes,
  preflightThresholdBytes,
  type DiskDeviceFn,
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
      total_size INTEGER,
      transferred_size INTEGER,
      artifact_size INTEGER,
      version_path TEXT,
      stopped_containers TEXT,
      artifact_path TEXT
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

/** Distinct st_dev per path prefix so temp dir and destination can differ. */
const separateDevices: DiskDeviceFn = async (dir) => (dir.includes('lb-dest') ? 2 : 1);
const sameDevice: DiskDeviceFn = async () => 1;

describe('buildDiskSpacePreflightWarning', () => {
  let destDir: string;
  beforeAll(async () => {
    destDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-dest-'));
  });
  afterAll(async () => {
    await fs.rm(destDir, { recursive: true, force: true });
  });

  const stagedArchive = {
    sourceType: 'database',
    sourceKind: 'server',
    destinationKind: 'local',
    dedup: false,
    encrypted: true,
    dbEngine: 'postgres',
  } as const;

  test('warns for the temp dir and a local destination on separate disks', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 'local', destinationPath: destDir },
      {
        shape: stagedArchive,
        database,
        tmpDir: os.tmpdir(),
        statfn: statfsWith(GIB / 2, 100 * GIB),
        devfn: separateDevices,
      }
    );
    const lines = warning.split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.startsWith('Low disk space: ')).toBe(true);
    }
    expect(lines[0]).toContain('stages its archive there before uploading');
    expect(lines[1]).toContain('the destination needs room');
  });

  test('one summed line when the temp dir and the destination share a disk', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 'local', destinationPath: destDir },
      {
        shape: stagedArchive,
        database,
        tmpDir: os.tmpdir(),
        // 1.5 GiB free: enough for either need alone (1 GiB), not both.
        statfn: statfsWith(1.5 * GIB, 100 * GIB),
        devfn: sameDevice,
      }
    );
    expect(warning.split('\n')).toHaveLength(1);
    expect(warning).toContain('below 2 GB');
    expect(warning).toContain('temp dir and destination share this disk');
    const roomy = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 'local', destinationPath: destDir },
      { shape: stagedArchive, database, statfn: statfsWith(3 * GIB, 100 * GIB), devfn: sameDevice }
    );
    expect(roomy).toBe('');
  });

  test('does not warn with enough space', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 'local', destinationPath: destDir },
      { database, tmpDir: os.tmpdir(), statfn: statfsWith(10 * GIB, 100 * GIB), devfn: separateDevices }
    );
    expect(warning).toBe('');
  });

  test('only checks the temp dir for non-local destinations', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 's3', destinationPath: 'prefix/' },
      { database, tmpDir: os.tmpdir(), statfn: statfsWith(GIB / 2, 100 * GIB) }
    );
    expect(warning.split('\n')).toHaveLength(1);
  });

  test('a streamed dedup dump of a huge database only needs 256 MiB of temp', async () => {
    const now = Math.floor(Date.now() / 1000);
    await database.run(sql`
      insert into backup_history (id, config_id, start_time, status, total_size, transferred_size, artifact_size)
      values (${'big-1'}, ${'cfg-big'}, ${now}, ${'success'}, ${100 * GIB}, ${GIB / 4}, ${GIB / 4})
    `);
    const shape = {
      sourceType: 'database',
      sourceKind: 'server',
      destinationKind: 's3',
      dedup: true,
      encrypted: false,
      dbEngine: 'postgres',
      dedupArchiveStaging: 'auto',
    } as const;
    // 10 GiB free used to warn (below 2 × 100 GiB); streaming needs 256 MiB.
    expect(
      await buildDiskSpacePreflightWarning(
        { id: 'cfg-big', destinationKind: 's3' },
        { shape, database, statfn: statfsWith(10 * GIB, 100 * GIB) }
      )
    ).toBe('');
    const tight = await buildDiskSpacePreflightWarning(
      { id: 'cfg-big', destinationKind: 's3' },
      { shape, database, statfn: statfsWith(100 * 1024 * 1024, 100 * GIB) }
    );
    expect(tight).toContain('below 256 MB; this deduplicated run keeps the packs');
    // A dedup local destination grows by artifactSize, not 2 × the dump.
    expect(
      await buildDiskSpacePreflightWarning(
        { id: 'cfg-big', destinationKind: 'local', destinationPath: destDir },
        {
          shape: { ...shape, destinationKind: 'local' },
          database,
          statfn: statfsWith(2 * GIB, 100 * GIB),
          devfn: separateDevices,
        }
      )
    ).toBe('');
  });

  test('runs that never stage here skip the temp dir', async () => {
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 'server', destinationPath: '/srv/x' },
      {
        shape: {
          sourceType: 'path',
          sourceKind: 'local',
          destinationKind: 'server',
          dedup: false,
          encrypted: false,
        },
        database,
        statfn: statfsWith(1, 100 * GIB),
      }
    );
    expect(warning).toBe('');
  });

  test('a local SQLite source counts its file size for the snapshot', async () => {
    const dbFile = path.join(destDir, 'big.db');
    await fs.writeFile(dbFile, Buffer.alloc(4096));
    const shape = {
      sourceType: 'database',
      sourceKind: 'local',
      destinationKind: 's3',
      dedup: true,
      encrypted: false,
      dbEngine: 'sqlite',
    } as const;
    const statfn: DiskStatfsFn = async () => ({ bavail: GIB / 2, bsize: 1, blocks: 100 * GIB });
    const warning = await buildDiskSpacePreflightWarning(
      { id: 'cfg-none', destinationKind: 's3' },
      { shape, sqliteSourcePath: dbFile, database, statfn }
    );
    expect(warning).toContain('this run writes a SQLite snapshot there first');
  });
});

describe('runDiskSpacePreflight (abort rule)', () => {
  let destDir: string;
  beforeAll(async () => {
    destDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-dest-abort-'));
  });
  afterAll(async () => {
    await fs.rm(destDir, { recursive: true, force: true });
  });

  const lastArchive = {
    totalSize: 10 * GIB,
    transferredSize: 10 * GIB,
    artifactSize: 10 * GIB,
    artifactPath: 's3://bucket/db/app.sql.gz',
  };
  const toS3 = {
    sourceType: 'database',
    sourceKind: 'server',
    destinationKind: 's3',
    dedup: false,
    encrypted: false,
    dbEngine: 'postgres',
  } as const;
  const plainToLocal = { ...toS3, destinationKind: 'local' } as const;
  const encryptedToLocal = { ...plainToLocal, encrypted: true } as const;

  test('aborts a staged archive that does not fit the temp dir, without a warning line', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 's3', destinationPath: 'db/' },
      { shape: toS3, lastRun: lastArchive, statfn: statfsWith(4 * GIB, 100 * GIB) }
    );
    expect(result.warning).toBe('');
    expect(result.abort).toContain('Not enough disk space to start this run:');
    expect(result.abort).toContain('(temp dir) has 4 GB free');
    expect(result.abort).toContain('needs about 10 GB');
    expect(result.abort).toContain('TMPDIR');
    expect(result.abort).toContain('DISK_PREFLIGHT=warn');
  });

  test('between 1× and 2× the archive only warns', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 's3', destinationPath: 'db/' },
      { shape: toS3, lastRun: lastArchive, statfn: statfsWith(15 * GIB, 100 * GIB) }
    );
    expect(result.abort).toBeNull();
    expect(result.warning).toStartWith('Low disk space: ');
  });

  test('DISK_PREFLIGHT=warn (mode warn) keeps the warning instead', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 's3', destinationPath: 'db/' },
      { shape: toS3, lastRun: lastArchive, mode: 'warn', statfn: statfsWith(4 * GIB, 100 * GIB) }
    );
    expect(result.abort).toBeNull();
    expect(result.warning).toContain('Low disk space: ');
  });

  test('a plain archive in place at a local destination checks artifactSize', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 'local', destinationPath: destDir },
      {
        shape: plainToLocal,
        lastRun: { ...lastArchive, artifactSize: 6 * GIB, artifactPath: `${destDir}/app.sql.gz` },
        statfn: statfsWith(5 * GIB, 100 * GIB),
        devfn: separateDevices,
      }
    );
    expect(result.abort).toContain('(destination) has 5 GB free');
    expect(result.abort).toContain('needs about 6 GB');
  });

  test('encrypted → local on one disk sums staged plaintext and destination ciphertext', async () => {
    const options = {
      shape: encryptedToLocal,
      lastRun: { ...lastArchive, artifactPath: `${destDir}/app.sql.gz.age` },
      devfn: sameDevice,
    };
    // 15 GiB fits either archive alone (10 GiB), not both (20 GiB).
    const shared = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 'local', destinationPath: destDir },
      { ...options, statfn: statfsWith(15 * GIB, 100 * GIB) }
    );
    expect(shared.abort).toContain('share this disk and need 20 GB together');
    expect(shared.warning).toBe('');
    // Separate disks: each side checked alone, 15 GiB is enough.
    const separate = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 'local', destinationPath: destDir },
      { ...options, devfn: separateDevices, statfn: statfsWith(15 * GIB, 100 * GIB) }
    );
    expect(separate.abort).toBeNull();
  });

  test('unknown free space never aborts', async () => {
    const failing: DiskStatfsFn = async () => {
      throw new Error('ENOSYS');
    };
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 'local', destinationPath: destDir },
      { shape: encryptedToLocal, lastRun: lastArchive, statfn: failing, devfn: sameDevice }
    );
    expect(result).toEqual({ warning: '', abort: null });
  });

  test('first run (no history) never aborts', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-first-run', destinationKind: 's3', destinationPath: 'db/' },
      { shape: toS3, database, statfn: statfsWith(GIB / 2, 100 * GIB) }
    );
    expect(result.abort).toBeNull();
    expect(result.warning).toContain('Low disk space: ');
  });

  test('a streamed dedup run never aborts, whatever the last archive', async () => {
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort', destinationKind: 'local', destinationPath: destDir },
      {
        shape: { ...plainToLocal, dedup: true },
        lastRun: { ...lastArchive, artifactPath: `${destDir}/app.sql.gz.chunks.json` },
        statfn: statfsWith(GIB / 2, 100 * GIB),
        devfn: sameDevice,
      }
    );
    expect(result.abort).toBeNull();
  });

  test('reads the last run from history (artifact path included)', async () => {
    const now = Math.floor(Date.now() / 1000);
    await database.run(sql`
      insert into backup_history (id, config_id, start_time, status, total_size, artifact_size, artifact_path)
      values (${'abort-1'}, ${'cfg-abort-db'}, ${now}, ${'success'}, ${10 * GIB}, ${10 * GIB}, ${'s3://b/x.tar.gz'})
    `);
    const result = await runDiskSpacePreflight(
      { id: 'cfg-abort-db', destinationKind: 's3' },
      { shape: toS3, database, statfn: statfsWith(GIB, 100 * GIB) }
    );
    expect(result.abort).toContain('needs about 10 GB');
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
    expect(await lastSuccessfulRunSizes('cfg-1', database)).toEqual({
      totalSize: 222,
      transferredSize: null,
      artifactSize: null,
      artifactPath: null,
    });
    expect(await lastSuccessfulRunSizes('cfg-2', database)).toBeNull();
  });
});

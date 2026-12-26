/**
 * SQLite restore test: decompress the dump into a temporary file, run
 * `PRAGMA integrity_check` and count user tables. Never touches the source
 * database or its live path.
 */
import { createClient } from '@libsql/client';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { RestoreArtifactInput } from '../restore-input';
import { checkTempSpace, estimateExtractionNeedBytes, gunzipInputToFile } from './archive';
import { RestoreTestUnavailableError } from './types';
import type { DatabaseObjectCounts } from '@/lib/database/object-counts';
import { assertObjectCounts } from './object-counts';

export type SqliteRestoreTestResult = {
  integrity: string;
  tables: number;
  counts: DatabaseObjectCounts;
  bytes: number;
  note: string;
};

export async function testSqliteRestoreArtifact(options: {
  input: RestoreArtifactInput;
  tempParentDir?: string;
  /** Objects the run recorded in its log (null for older runs). */
  recorded?: DatabaseObjectCounts | null;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<SqliteRestoreTestResult> {
  const log = options.log ?? (() => {});
  const { input, signal } = options;
  signal?.throwIfAborted();

  const rawBytes =
    input.kind === 'stream'
      ? input.rawSize ?? null
      : (await fs.stat(input.path).catch(() => null))?.size ?? null;
  const need = estimateExtractionNeedBytes({
    rawBytes,
    compressedBytes: input.kind === 'file' ? rawBytes : null,
  });
  const space = await checkTempSpace(need, options.tempParentDir ?? os.tmpdir());
  if (!space.enough) {
    throw new RestoreTestUnavailableError(
      `Not enough free temp space to restore the SQLite snapshot: need about ${need} bytes, ${space.path} has ${space.freeBytes ?? 'unknown'} free.`,
      { reason: 'insufficient-temp-space' }
    );
  }

  const tempDir = await fs.mkdtemp(
    path.join(options.tempParentDir ?? os.tmpdir(), 'lazybackup-restore-test-sqlite-')
  );
  const dbPath = path.join(tempDir, 'restored.sqlite');
  let client: ReturnType<typeof createClient> | null = null;
  try {
    signal?.throwIfAborted();
    log('Decompressing SQLite snapshot into a temporary file…');
    const bytes = await gunzipInputToFile(input, dbPath, signal);
    signal?.throwIfAborted();
    client = createClient({ url: `file:${dbPath}` });
    const integrity = await client.execute('PRAGMA integrity_check');
    const values = integrity.rows.map((row) => String(Object.values(row)[0] ?? ''));
    if (values.length === 0 || values[0]?.toLowerCase() !== 'ok') {
      throw new Error(
        `SQLite integrity_check failed: ${values.slice(0, 5).join('; ') || 'no result'}`
      );
    }
    const tablesResult = await client.execute(
      "SELECT type, count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' GROUP BY type"
    );
    const count = (type: string) =>
      Number(tablesResult.rows.find((row) => row.type === type)?.n ?? 0);
    const tables = count('table');
    const counts: DatabaseObjectCounts = {
      tables,
      views: count('view'),
      routines: 0,
      triggers: count('trigger'),
      events: 0,
    };
    assertObjectCounts(options.recorded, counts, log);
    log(`SQLite integrity_check: ok; ${tables} table(s).`);
    return {
      integrity: 'ok',
      tables,
      counts,
      bytes,
      note: `Restored SQLite snapshot to a temporary file: integrity_check ok, ${tables} table${tables === 1 ? '' : 's'}`,
    };
  } finally {
    try {
      client?.close();
    } catch {
      // ignore
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

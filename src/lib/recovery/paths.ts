import fs from 'fs/promises';
import path from 'path';
import { resolveSqliteFilePath } from '@/lib/db/sqlite-path';

/** Live SQLite file for this instance (DATABASE_URL). */
export function instanceDbPath(): string {
  return resolveSqliteFilePath();
}

/** Scratch space for downloaded and staged archives, next to the database. */
export function recoveryWorkDir(dbPath: string = instanceDbPath()): string {
  return path.join(path.dirname(dbPath), 'recovery-tmp');
}

/**
 * Drop archives and stage scratch left by the previous process. The ready job
 * lives in memory only, so after a restart these files are stale copies of the
 * database archive (which hold SSH keys and the age vault).
 */
export async function clearRecoveryWorkDir(dbPath: string = instanceDbPath()): Promise<void> {
  await fs.rm(recoveryWorkDir(dbPath), { recursive: true, force: true });
}

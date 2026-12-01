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

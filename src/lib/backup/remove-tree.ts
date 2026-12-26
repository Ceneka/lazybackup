import { execFile } from 'child_process';
import fs from 'fs/promises';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Best-effort removal of a temporary tree LazyBackup created. A restored
 * read-only folder keeps its entries from being deleted unless we run as root,
 * so its permissions are opened first (`chmod -R` does not follow symlinks).
 */
export async function removeTree(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  // Only a real folder: chmod follows a symlink given as its argument.
  const left = await fs.lstat(dir).catch(() => null);
  if (!left?.isDirectory()) return;
  await execFileAsync('chmod', ['-R', 'u+rwX', '--', dir]).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

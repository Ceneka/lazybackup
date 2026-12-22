/**
 * Safe extraction of a `.tar.gz` archive into a fresh temp directory.
 * Shared by path restores and restore tests so both use the same safety and
 * external-symlink cleanup behavior.
 */
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { assertSafeTarGzArchive } from './archive-safety';

const execFileAsync = promisify(execFile);

export async function extractTarGzArchive(
  archivePath: string,
  signal?: AbortSignal
): Promise<{ treePath: string; tempDir: string }> {
  signal?.throwIfAborted();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-extract-'));
  try {
    signal?.throwIfAborted();
    const externalSymlinks = await assertSafeTarGzArchive(archivePath, {
      allowExternalSymlinks: true,
      signal,
    });
    signal?.throwIfAborted();
    await execFileAsync(
      'tar',
      ['-xzf', archivePath, '-C', tempDir],
      {
        maxBuffer: 10 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      }
    );
    // Drop symlinks that point outside the extracted tree (same data-loss semantics as
    // rsync --safe-links on plain path backups, but without failing the whole restore).
    for (const member of externalSymlinks) {
      const name = member.name.replace(/^\.\//, '').replace(/\/+$/, '');
      if (!name || name === '.') continue;
      const target = path.join(tempDir, name);
      const stat = await fs.lstat(target).catch(() => null);
      if (stat?.isSymbolicLink()) {
        console.warn(
          `Skipping external symlink during restore: ${name} -> ${member.linkTarget}`
        );
        await fs.rm(target, { force: true });
      }
    }
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  const entries = await fs.readdir(tempDir);
  if (entries.length === 1) {
    return { treePath: path.join(tempDir, entries[0]!), tempDir };
  }
  return { treePath: tempDir, tempDir };
}

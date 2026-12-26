/**
 * Temporary names for archives while they are being written to a destination.
 *
 * The final archive name is only ever produced by a rename of a complete,
 * synced file, so an interrupted run (full disk, kill, cut connection) cannot
 * replace the previous good archive with a truncated one.
 */
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import type { RemoteCommandRunner } from './verify-artifact';

const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"';

/** `.<archive>.<16 hex>.partial`, matched by {@link PARTIAL_ARCHIVE_RE}. */
export function partialArchiveName(archiveName: string): string {
  return `.${archiveName}.${randomBytes(8).toString('hex')}.partial`;
}

/**
 * Exactly what {@link partialArchiveName} produces for the archives LazyBackup
 * lands: a volume, folder, Git or instance archive (`.tar.gz`), a SQL dump
 * (`.sql.gz`) or a SQLite snapshot (`.sqlite.gz`), each optionally encrypted
 * (`.age`). The storage root also holds mirrors of user folders, whose own
 * `.partial` files must survive the startup sweep.
 */
export const PARTIAL_ARCHIVE_RE =
  /^\.[^/]+\.(?:tar|sql|sqlite)\.gz(?:\.age)?\.[0-9a-f]{16}\.partial$/;

/** Some network/FUSE filesystems do not implement fsync; real I/O errors still fail. */
function isFsyncUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS';
}

export async function fsyncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } catch (error) {
    if (!isFsyncUnsupported(error)) throw error;
  } finally {
    await handle.close();
  }
}

/** Best effort: makes the rename itself durable where directories can be synced. */
export async function fsyncDirectory(dirPath: string): Promise<void> {
  try {
    const handle = await fs.open(dirPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // The archive is complete and in place; only the rename may be replayed.
  }
}

const TARGET_IS_DIR = '__lazybackup_target_is_dir__';

/**
 * Size check, `sync` (whole-system on tools that ignore the argument) and
 * rename, in one POSIX `sh` command. `mv` onto a directory would move the file
 * inside it, so that case is refused.
 */
export function buildRemoteCommitCommand(
  partialPath: string,
  finalPath: string,
  expectedSize: number
): string {
  const script = [
    `if [ -d "$2" ]; then echo ${TARGET_IS_DIR}; exit 3; fi`,
    'size=$(wc -c < "$1") || exit 4',
    `if [ "$size" -ne ${expectedSize} ]; then echo "size $size, expected ${expectedSize}" >&2; exit 5; fi`,
    'sync "$1" 2>/dev/null || sync 2>/dev/null || :',
    'mv -f -- "$1" "$2"',
  ].join('; ');
  return `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(script)} sh ${remotePathShellWord(
    partialPath
  )} ${remotePathShellWord(finalPath)}`;
}

export async function commitRemotePartial(
  run: RemoteCommandRunner,
  options: { partialPath: string; finalPath: string; expectedSize: number }
): Promise<void> {
  const result = await run(
    buildRemoteCommitCommand(options.partialPath, options.finalPath, options.expectedSize)
  );
  if (result.stdout.includes(TARGET_IS_DIR)) {
    throw new Error(
      `Cannot write the archive to ${options.finalPath}: a directory with that name exists on the server`
    );
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(
      `The archive was uploaded but could not be moved to ${options.finalPath}: ${detail || `exit ${result.code ?? 'unknown'}`}`
    );
  }
}

/** Best-effort removal after a failed upload (the connection may be gone). */
export async function discardRemotePartial(
  run: RemoteCommandRunner,
  partialPath: string
): Promise<void> {
  await run(`${REMOTE_STANDARD_PATH} rm -f -- ${remotePathShellWord(partialPath)}`).catch(
    () => undefined
  );
}

/**
 * Remove partials of this same archive that a killed run or a cut connection
 * left on the server (the local startup sweep cannot reach them). Only exact
 * generated names older than a day are matched.
 */
export function buildRemotePartialSweepCommand(
  remoteDirectory: string,
  archiveName: string
): string {
  const escaped = archiveName.replace(/[\\*?[\]]/g, '\\$&');
  const pattern = `.${escaped}.${'[0-9a-f]'.repeat(16)}.partial`;
  return `${REMOTE_STANDARD_PATH} find ${remotePathShellWord(
    remoteDirectory
  )} -maxdepth 1 -type f -name ${shellSingleQuote(pattern)} -mtime +0 -exec rm -f -- {} ';'`;
}

export async function sweepRemotePartials(
  run: RemoteCommandRunner,
  remoteDirectory: string,
  archiveName: string
): Promise<void> {
  await run(buildRemotePartialSweepCommand(remoteDirectory, archiveName)).catch(() => undefined);
}

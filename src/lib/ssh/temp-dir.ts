import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

/** Directory that passed the write probe; re-checked cheaply on reuse. */
let resolvedDir: string | null = null;
/** Shared in-flight probe so concurrent first callers do not race. */
let pending: Promise<string> | null = null;

function candidateDirs(): string[] {
  const candidates: string[] = [];
  const sshKeys = process.env.SSH_KEYS_PATH?.trim();
  if (sshKeys) {
    const expanded = sshKeys.startsWith('~')
      ? sshKeys.replace(/^~(?=\/|$)/, process.env.HOME || '')
      : sshKeys;
    if (expanded) {
      candidates.push(path.join(path.resolve(expanded), 'lazybackup-tmp'));
    }
  }
  candidates.push(path.join(tmpdir(), 'lazybackup-ssh'));
  return candidates;
}

async function probeDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  // Unique per call: a pid-only name let concurrent probes delete each
  // other's file (ENOENT on unlink) and fail healthy backups.
  const probe = path.join(dir, `.w-${process.pid}-${randomUUID()}`);
  await fs.writeFile(probe, '', { mode: 0o600, flag: 'wx' });
  await fs.rm(probe, { force: true });
}

async function resolveDir(): Promise<string> {
  let lastError: unknown;
  for (const dir of candidateDirs()) {
    try {
      await probeDir(dir);
      return dir;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Cannot create a mode-0700 SSH temp directory: ${
      lastError instanceof Error ? lastError.message : 'permission denied'
    }`
  );
}

async function stillUsable(dir: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(dir);
    return stat.isDirectory() && (stat.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

/**
 * Mode-0700 directory for temporary SSH identities.
 * SSH_KEYS_PATH is often bind-mounted read-only in Docker, so we fall back
 * to os.tmpdir()/lazybackup-ssh. The write probe runs once per process (and
 * again only if the directory disappears or loses its mode, e.g. /tmp was
 * cleaned); concurrent callers share one probe.
 */
export async function ensureSshTempDir(): Promise<string> {
  if (resolvedDir && (await stillUsable(resolvedDir))) return resolvedDir;
  resolvedDir = null;
  if (!pending) {
    pending = resolveDir()
      .then((dir) => {
        resolvedDir = dir;
        return dir;
      })
      .finally(() => {
        pending = null;
      });
  }
  return pending;
}

/** Test seam: forget the cached directory. */
export function resetSshTempDirCacheForTests(): void {
  resolvedDir = null;
  pending = null;
}

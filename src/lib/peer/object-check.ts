/**
 * On-disk object inspection used by Bro Space object checks (Part D):
 * - the full LazyBackup sync worker answering host-requested checks for the
 *   objects it stores on behalf of that host;
 * - the direct `POST /api/peers/store/check` route used by full peers.
 *
 * Files are always read from the peer namespace on disk (never from an index),
 * validated so a symlink cannot escape `peers/<peerId>`, and hashed in a
 * streaming pass when requested. ENOENT is the only "missing" answer, and only
 * while the storage folder itself is there (an unmounted disk is not lost
 * data); every other failure is reported as `error`.
 */
import fs from 'fs/promises';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import path from 'path';
import { peerDataDir, peerObjectPath } from './storage';
import { mapWithConcurrency } from '@/lib/dedup/concurrency';

export type PeerDiskCheckResult = {
  key: string;
  exists: boolean;
  size?: number;
  sha256?: string;
  error?: string;
};

export type PeerDiskCheckInput = { key: string; hash: boolean };

function shortFsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return error.name;
  }
  if (error instanceof Error && /not a regular file/i.test(error.message)) {
    return 'Not a regular file';
  }
  if (error instanceof Error && /escapes|symbolic/i.test(error.message)) {
    return 'Invalid object path';
  }
  return 'read failed';
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function hashFileStreaming(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  const stream = createReadStream(filePath, { signal });
  try {
    for await (const chunk of stream) {
      hash.update(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

/**
 * Check one object in `peers/<peerId>/<key>` from disk. Never follows a
 * symlink outside the namespace; a symlink or non-regular file is an error,
 * not missing data.
 */
export async function checkPeerObjectOnDisk(
  peerId: string,
  input: PeerDiskCheckInput,
  signal?: AbortSignal
): Promise<PeerDiskCheckResult> {
  const base = { key: input.key };
  let filePath: string;
  try {
    filePath = peerObjectPath(peerId, input.key);
  } catch {
    return { ...base, exists: false, error: 'Invalid object key' };
  }
  signal?.throwIfAborted();
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (isMissingError(error)) {
      const rootExists = await fs.stat(peerDataDir(peerId)).then(() => true, () => false);
      return rootExists
        ? { ...base, exists: false }
        : { ...base, exists: true, error: 'Storage folder not found' };
    }
    return { ...base, exists: true, error: shortFsError(error) };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ...base, exists: true, size: stat.size, error: 'Not a regular file' };
  }
  // Intermediate directories could be symlinks planted out of band; confirm
  // the real path still lives inside this peer's namespace before reading.
  try {
    const root = await fs.realpath(peerDataDir(peerId));
    const real = await fs.realpath(filePath);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      return { ...base, exists: true, size: stat.size, error: 'Invalid object path' };
    }
  } catch (error) {
    if (isMissingError(error)) return { ...base, exists: false };
    return { ...base, exists: true, size: stat.size, error: shortFsError(error) };
  }
  if (!input.hash) {
    return { ...base, exists: true, size: stat.size };
  }
  try {
    signal?.throwIfAborted();
    let sha256 = await hashFileStreaming(filePath, signal);
    // A pack is named after its hash: read it again before reporting a mismatch.
    const packId = /\/packs\/([0-9a-f]{64})\.pack$/.exec(input.key)?.[1];
    if (packId && sha256 !== packId) sha256 = await hashFileStreaming(filePath, signal);
    return { ...base, exists: true, size: stat.size, sha256 };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isMissingError(error)) return { ...base, exists: false };
    return { ...base, exists: true, size: stat.size, error: shortFsError(error) };
  }
}

/** Run checks with bounded concurrency, preserving request order. */
export async function checkPeerObjectsOnDisk(
  peerId: string,
  checks: readonly PeerDiskCheckInput[],
  options: { concurrency?: number; signal?: AbortSignal } = {}
): Promise<PeerDiskCheckResult[]> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  return mapWithConcurrency(checks, concurrency, (check) =>
    checkPeerObjectOnDisk(peerId, check, options.signal)
  );
}

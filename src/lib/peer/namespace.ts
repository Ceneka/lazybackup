import fs from 'fs/promises';
import type { Dirent } from 'fs';
import path from 'path';

export type PeerNamespaceStats = { bytes: number; files: number; dirs: number };

export function getPeerStorageRoot(): string {
  const root = process.env.BACKUP_STORAGE_PATH || './backups';
  return path.resolve(root, 'peers');
}

/**
 * Staging area for in-flight uploads. It sits beside the peer namespaces (never
 * inside one), on the same filesystem as them, so the disk check covers it and
 * the final rename is atomic.
 */
export const PEER_INCOMING_DIRNAME = '.incoming';

export function getPeerIncomingDir(): string {
  return path.join(getPeerStorageRoot(), PEER_INCOMING_DIRNAME);
}

export function peerDataDir(peerId: string): string {
  // Peer ids are nanoid values. Refuse anything that could address the staging
  // directory or escape the peers root.
  if (!peerId || peerId.startsWith('.') || /[\\/]/.test(peerId)) {
    throw new Error('Invalid peer id');
  }
  return path.join(getPeerStorageRoot(), peerId);
}

export async function dirStats(dir: string): Promise<PeerNamespaceStats> {
  const totals: PeerNamespaceStats = { bytes: 0, files: 0, dirs: 0 };
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return totals;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      totals.dirs += 1;
      const nested = await dirStats(full);
      totals.bytes += nested.bytes;
      totals.files += nested.files;
      totals.dirs += nested.dirs;
    } else if (entry.isFile()) {
      const st = await fs.stat(full);
      totals.bytes += st.size;
      totals.files += 1;
    }
  }
  return totals;
}

import path from 'path';
import { CHUNK_STORE_DIR, isChunkManifestName, parseChunkManifest } from '@/lib/dedup';
import { parseVersionDirName } from '@/lib/backup/version-names';
import { readCatalogManifest } from './dedup-catalog';

/** Where a deduplicated run keeps its objects, worked out from its manifest key alone. */
export function chunkStoreOfManifestKey(
  manifestKey: string
): { base: string; relPath: string; storePrefix: string } | null {
  const name = path.posix.basename(manifestKey);
  if (!isChunkManifestName(name)) return null;
  const dir = path.posix.dirname(manifestKey) === '.' ? '' : path.posix.dirname(manifestKey);
  const folder = path.posix.basename(dir);
  const versioned = folder !== '' && parseVersionDirName(folder) !== null;
  const parent = path.posix.dirname(dir);
  const base = versioned ? (parent === '.' ? '' : parent) : dir;
  return {
    base,
    relPath: versioned ? `${folder}/${name}` : name,
    storePrefix: base ? `${base}/${CHUNK_STORE_DIR}` : CHUNK_STORE_DIR,
  };
}

export type RunPack = { packKey: string; indexKeys: string[] };

export function packObjectKeys(storePrefix: string, packId: string): RunPack {
  return {
    packKey: `${storePrefix}/packs/${packId}.pack`,
    indexKeys: [`${storePrefix}/index/${packId}.idx.age`, `${storePrefix}/index/${packId}.idx`],
  };
}

/**
 * Packs a deduplicated run needs, read from the sender's catalog copy of its
 * manifest. Null when this host has no copy (the friend may still have it).
 */
export async function readRunPacks(
  peerId: string,
  manifestKey: string
): Promise<RunPack[] | null> {
  const location = chunkStoreOfManifestKey(manifestKey);
  if (!location) return null;
  let bytes: Uint8Array;
  try {
    bytes = await readCatalogManifest(peerId, location.base, location.relPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  return parseChunkManifest(bytes).packs.map((packId) => packObjectKeys(location.storePrefix, packId));
}

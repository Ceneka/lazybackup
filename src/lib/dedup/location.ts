/**
 * Pure chunk-store location derivation from a manifest path and its `store`
 * field. S3 keys and SSH paths are derived purely by string (drop the last one
 * or two segments), never via path.join/normalize on untrusted destination
 * strings. Local paths are already resolved and use the same depth rule.
 */
import path from 'path';
import {
  CHUNK_STORE_DIR,
  isSafeChunkStoreRelPath,
  manifestStoreResolvesToStore,
} from './manifest';

export type DerivedStoreLocation = {
  /** Destination base (local dir, S3 prefix or remote path). */
  base: string;
  /** Manifest path relative to that base (1 or 2 segments). */
  manifestRelPath: string;
};

function storeDropCount(storeField: string): 1 | 2 | null {
  if (!isSafeChunkStoreRelPath(storeField)) return null;
  return storeField === CHUNK_STORE_DIR ? 1 : 2;
}

export function deriveLocalManifestLocation(
  manifestPath: string,
  storeField: string
): DerivedStoreLocation | null {
  const drop = storeDropCount(storeField);
  if (!drop) return null;
  if (typeof manifestPath !== 'string' || !manifestPath || /[\0\r\n]/.test(manifestPath)) {
    return null;
  }
  const abs = path.resolve(manifestPath);
  const manifestDir = path.dirname(abs);
  const base = drop === 1 ? manifestDir : path.dirname(manifestDir);
  const manifestRelPath = path.relative(base, abs).split(path.sep).join('/');
  if (
    !manifestRelPath ||
    manifestRelPath.startsWith('../') ||
    path.isAbsolute(manifestRelPath) ||
    !manifestStoreResolvesToStore(manifestRelPath, storeField)
  ) {
    return null;
  }
  return { base, manifestRelPath };
}

export function deriveS3ManifestLocation(
  manifestKey: string,
  storeField: string
): DerivedStoreLocation | null {
  const drop = storeDropCount(storeField);
  if (!drop) return null;
  if (typeof manifestKey !== 'string' || !manifestKey || /[\0\r\n\\]/.test(manifestKey)) {
    return null;
  }
  const segments = manifestKey.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  if (segments.length < drop) return null;
  const manifestRelPath = segments.slice(-drop).join('/');
  if (!manifestStoreResolvesToStore(manifestRelPath, storeField)) return null;
  return { base: segments.slice(0, -drop).join('/'), manifestRelPath };
}

export function deriveRemoteManifestLocation(
  manifestRemote: string,
  storeField: string
): DerivedStoreLocation | null {
  const drop = storeDropCount(storeField);
  if (!drop) return null;
  if (
    typeof manifestRemote !== 'string' ||
    !manifestRemote ||
    /[\0\r\n\\]/.test(manifestRemote)
  ) {
    return null;
  }
  const segments = manifestRemote.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === '.' || segment === '..') return null;
    if (index === 0 && (segment === '' || segment === '~')) continue;
    if (!segment) return null;
  }
  if (segments.length < drop) return null;
  const manifestSegments = segments.slice(-drop);
  if (manifestSegments.some((segment) => !segment)) return null;
  const manifestRelPath = manifestSegments.join('/');
  if (!manifestStoreResolvesToStore(manifestRelPath, storeField)) return null;
  const baseSegments = segments.slice(0, -drop);
  if (baseSegments.length === 0) return null;
  let base = baseSegments.join('/');
  if (base === '' && baseSegments.length === 1 && baseSegments[0] === '') {
    base = '/';
  }
  if (!base) return null;
  return { base, manifestRelPath };
}

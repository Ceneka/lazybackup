import { partKey, VERSION_ID_PATTERN, FOLDER_ID_PATTERN } from './layout';
import { OwnError } from './errors';

/**
 * manifest.age is written last. A version exists for restore only when its
 * manifest is present; it lists every part with its ciphertext digest.
 */
export type ManifestPart = {
  n: number;
  key: string;
  plainBytes: number;
  cipherBytes: number;
  sha256: string;
};

export type Manifest = {
  v: 1;
  clientId: string;
  folderId: string;
  versionId: string;
  label: string;
  sourcePath: string;
  createdAt: string;
  /** Size of the whole tar.gz stream (all parts, before encryption). */
  plainBytes: number;
  /** sha256 of the whole tar.gz stream. */
  tarSha256: string;
  /**
   * Size of the uncompressed tar stream (headers, file bytes, padding). Restore
   * caps extraction at this size and checks free disk space against it. Absent on
   * manifests written before it was recorded; restore then falls back to plainBytes.
   */
  tarBytes?: number;
  parts: ManifestPart[];
};

const HEX64 = /^[0-9a-f]{64}$/;

export function buildManifest(input: Omit<Manifest, 'v'>): Manifest {
  return { v: 1, ...input };
}

function damaged(detail: string): OwnError {
  return new OwnError('damaged', `This backup's index is damaged (${detail}). Try an older version.`);
}

/** Validate a decrypted manifest against the folder and version it was fetched for. */
export function parseManifest(
  value: unknown,
  expect: { folderId: string; versionId: string }
): Manifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw damaged('not an object');
  const m = value as Record<string, unknown>;
  if (m.v !== 1) throw damaged('unknown format version');
  if (typeof m.clientId !== 'string' || !m.clientId) throw damaged('client id missing');
  if (m.folderId !== expect.folderId || !FOLDER_ID_PATTERN.test(expect.folderId)) {
    throw damaged('folder id mismatch');
  }
  if (m.versionId !== expect.versionId || !VERSION_ID_PATTERN.test(expect.versionId)) {
    throw damaged('version id mismatch');
  }
  if (typeof m.label !== 'string') throw damaged('label missing');
  if (typeof m.sourcePath !== 'string') throw damaged('source path missing');
  if (typeof m.createdAt !== 'string') throw damaged('created time missing');
  if (!isByteCount(m.plainBytes) || m.plainBytes < 1) throw damaged('size missing');
  if (typeof m.tarSha256 !== 'string' || !HEX64.test(m.tarSha256)) throw damaged('digest missing');
  // A tar stream is always whole 512-byte blocks; anything else is not one we wrote.
  if (m.tarBytes !== undefined && (!isByteCount(m.tarBytes) || m.tarBytes < 1024 || m.tarBytes % 512 !== 0)) {
    throw damaged('uncompressed size invalid');
  }
  if (!Array.isArray(m.parts) || m.parts.length === 0) throw damaged('no parts');

  const parts: ManifestPart[] = m.parts.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw damaged('part malformed');
    const p = raw as Record<string, unknown>;
    if (p.n !== index + 1) throw damaged('parts out of order');
    if (!isByteCount(p.plainBytes) || !isByteCount(p.cipherBytes)) throw damaged('part size missing');
    if (typeof p.sha256 !== 'string' || !HEX64.test(p.sha256)) throw damaged('part digest missing');
    const key = partKey(expect.folderId, expect.versionId, index + 1);
    if (p.key !== key) throw damaged('part key mismatch');
    return { n: index + 1, key, plainBytes: p.plainBytes, cipherBytes: p.cipherBytes, sha256: p.sha256 };
  });

  const total = parts.reduce((sum, part) => sum + part.plainBytes, 0);
  if (total !== m.plainBytes) throw damaged('part sizes do not add up');

  return {
    v: 1,
    clientId: m.clientId,
    folderId: expect.folderId,
    versionId: expect.versionId,
    label: m.label,
    sourcePath: m.sourcePath,
    createdAt: m.createdAt,
    plainBytes: m.plainBytes,
    tarSha256: m.tarSha256,
    ...(m.tarBytes !== undefined ? { tarBytes: m.tarBytes as number } : {}),
    parts,
  };
}

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

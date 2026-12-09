import { randomBytes } from 'crypto';

/**
 * Object-key layout the host enforces for own backups:
 *   v1/f/<folderId>/<versionId>/part-NNNN.age
 *   v1/f/<folderId>/<versionId>/manifest.age
 * folderId is random (never derived from the path). versionId is
 * `YYYYMMDDTHHMMSSZ-<4 hex>` in UTC, so lexical order is time order.
 */
export const FOLDER_ID_PATTERN = /^[A-Za-z0-9_-]{16}$/;
export const VERSION_ID_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{4}$/;
export const MAX_PART_NUMBER = 9999;

export function newFolderId(): string {
  return randomBytes(12).toString('base64url');
}

export function newVersionId(now: Date): string {
  const iso = now.toISOString(); // 2026-12-04T05:44:36.123Z
  const stamp =
    iso.slice(0, 4) +
    iso.slice(5, 7) +
    iso.slice(8, 10) +
    'T' +
    iso.slice(11, 13) +
    iso.slice(14, 16) +
    iso.slice(17, 19) +
    'Z';
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

/** ISO start time encoded in a version id, or null when the id is malformed. */
export function versionStartedAt(versionId: string): string | null {
  const match = VERSION_ID_PATTERN.exec(versionId);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`;
}

export function folderPrefix(folderId: string): string {
  assertFolderId(folderId);
  return `v1/f/${folderId}/`;
}

export function versionPrefix(folderId: string, versionId: string): string {
  assertVersionId(versionId);
  return `${folderPrefix(folderId)}${versionId}/`;
}

export function partKey(folderId: string, versionId: string, n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > MAX_PART_NUMBER) {
    throw new Error(`Part number out of range: ${n}`);
  }
  return `${versionPrefix(folderId, versionId)}part-${String(n).padStart(4, '0')}.age`;
}

export function manifestKey(folderId: string, versionId: string): string {
  return `${versionPrefix(folderId, versionId)}manifest.age`;
}

export type ParsedKey = {
  folderId: string;
  versionId: string;
  /** "manifest" or "part" (with its number). */
  kind: 'manifest' | 'part';
  n: number | null;
};

/** Parse a host key back into its parts, or null when it is not ours. */
export function parseObjectKey(key: string): ParsedKey | null {
  const match = /^v1\/f\/([A-Za-z0-9_-]{16})\/([^/]+)\/(manifest\.age|part-(\d{4})\.age)$/.exec(key);
  if (!match) return null;
  const [, folderId, versionId, file, partNumber] = match;
  if (!VERSION_ID_PATTERN.test(versionId!)) return null;
  if (file === 'manifest.age') {
    return { folderId: folderId!, versionId: versionId!, kind: 'manifest', n: null };
  }
  return { folderId: folderId!, versionId: versionId!, kind: 'part', n: Number(partNumber) };
}

function assertFolderId(folderId: string): void {
  if (!FOLDER_ID_PATTERN.test(folderId)) throw new Error('Invalid folder id');
}

function assertVersionId(versionId: string): void {
  if (!VERSION_ID_PATTERN.test(versionId)) throw new Error('Invalid version id');
}

import { PeerUploadLimitError } from './upload-limit';

/**
 * Policy for the peer opaque store (`/api/peers/store`).
 *
 * LazyBro peers (`kind: lazybro`, empty remote base URL) may only write the
 * object layout their app produces: folder/version parts and manifests, plus
 * optional key-escrow blobs. Anything else is refused so a friend's client
 * cannot use the store as a general file drop.
 */

/** Folder ids: 16 url-safe chars. Version ids: `YYYYMMDDTHHMMSSZ-xxxx` (hex suffix). */
export const LAZYBRO_STORE_KEY_RE =
  /^v1\/(f\/[A-Za-z0-9_-]{16}\/\d{8}T\d{6}Z-[0-9a-f]{4}\/(manifest|part-\d{4})\.age|k\/[A-Za-z0-9_-]{16}\.age)$/;

export const FOLDER_ID_RE = /^[A-Za-z0-9_-]{16}$/;
export const VERSION_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{4}$/;

/** A LazyBro peer is outbound-only: it never has a remote base URL on our side. */
export function isLazybroPeer(peer: { remoteBaseUrl: string }): boolean {
  return !(peer.remoteBaseUrl ?? '').trim();
}

export class LazybroStoreKeyError extends PeerUploadLimitError {
  constructor() {
    super('Object key is not allowed for a LazyBro peer', 400);
    this.name = 'LazybroStoreKeyError';
  }
}

/** Throws unless `rawKey` (exactly as sent, not normalised) matches the LazyBro layout. */
export function assertLazybroStoreKey(rawKey: string): void {
  if (!LAZYBRO_STORE_KEY_RE.test(rawKey)) {
    throw new LazybroStoreKeyError();
  }
}

/**
 * Effective byte cap for a peer's stored data: the agreed quota, lowered by the
 * owner's optional cap. A cap above the quota never raises it.
 */
export function effectiveStoreLimitBytes(
  quotaBytes: number,
  storeLimitBytes?: number | null
): number {
  if (storeLimitBytes == null || !Number.isFinite(storeLimitBytes)) return quotaBytes;
  return Math.min(quotaBytes, storeLimitBytes);
}

export const STORE_LIST_DEFAULT_LIMIT = 1000;
export const STORE_LIST_MAX_LIMIT = 5000;

export function parseStoreListLimit(raw: string | null): number {
  if (raw == null || raw.trim() === '') return STORE_LIST_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw.trim())) {
    throw new PeerUploadLimitError(`limit must be an integer from 1 to ${STORE_LIST_MAX_LIMIT}`, 400);
  }
  const n = Number(raw.trim());
  if (n < 1 || n > STORE_LIST_MAX_LIMIT) {
    throw new PeerUploadLimitError(`limit must be an integer from 1 to ${STORE_LIST_MAX_LIMIT}`, 400);
  }
  return n;
}

/** Opaque list cursor: base64url of the last key returned. */
export function encodeStoreCursor(lastKey: string): string {
  return Buffer.from(lastKey, 'utf8').toString('base64url');
}

export function decodeStoreCursor(cursor: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new PeerUploadLimitError('Invalid cursor', 400);
  }
  const key = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!key) throw new PeerUploadLimitError('Invalid cursor', 400);
  return key;
}

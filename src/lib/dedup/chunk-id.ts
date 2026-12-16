/**
 * Chunk identifiers for the dedup store.
 *
 * Unencrypted stores use plain SHA-256 of the raw chunk bytes. Encrypted stores
 * use HMAC-SHA256 with a per-backup-config key derived from the active age
 * identity: the object names then reveal nothing about the content, so a
 * storage provider cannot confirm that a known file/chunk is present.
 */
import { createHash, createHmac, hkdfSync } from 'crypto';

const CHUNK_ID_HEX_RE = /^[0-9a-f]{64}$/;
const CHUNK_KEY_SALT = 'lazybackup/chunk-id/v1';

/** Plain chunk id: SHA-256 hex of the raw (uncompressed) chunk bytes. */
export function plainChunkId(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Derive the 32-byte HMAC key used for keyed chunk ids.
 *
 * `identity` is the active age vault secret (`AGE-SECRET-KEY-1…`), `scope` is
 * the backup config id and `recipients` is the age recipient set (active +
 * recovery) chunks are encrypted to. The HKDF info folds a canonical
 * fingerprint of the sorted, de-duplicated recipients into the scope, so a
 * manifest written for a new recipient set never reuses chunks that are only
 * encrypted to the old set (a recovery-key-only restore must still work).
 *
 * Changing the active age key or the recipient set changes the derived key,
 * so new chunk ids no longer match the previous store objects and dedup
 * restarts once (old chunks become unreferenced and are swept by GC). That is
 * expected and safe: the old ids remain restorable as long as the old
 * identity stays in the vault for decryption.
 */
export function deriveChunkKey(
  identity: string,
  scope: string,
  recipients: readonly string[]
): Buffer {
  if (!identity) {
    throw new Error('Chunk key identity is required');
  }
  if (!scope) {
    throw new Error('Chunk key scope is required');
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new Error('Chunk key recipients are required');
  }
  for (const recipient of recipients) {
    if (typeof recipient !== 'string' || !recipient.trim()) {
      throw new Error('Chunk key recipients must be non-empty strings');
    }
  }
  const canonical = [...new Set(recipients)].sort().join('\n');
  const recipientFingerprint = createHash('sha256')
    .update(canonical, 'utf8')
    .digest('hex');
  const derived = hkdfSync(
    'sha256',
    Buffer.from(identity, 'utf8'),
    Buffer.from(CHUNK_KEY_SALT, 'utf8'),
    Buffer.from(`${scope}\n${recipientFingerprint}`, 'utf8'),
    32
  );
  return Buffer.from(derived);
}

/** Keyed chunk id: HMAC-SHA256 hex of the raw chunk bytes. */
export function keyedChunkId(key: Uint8Array, buf: Uint8Array): string {
  if (!key || key.byteLength === 0) {
    throw new Error('Chunk key is required');
  }
  return createHmac('sha256', key).update(buf).digest('hex');
}

export function isChunkIdHex(value: string): boolean {
  return CHUNK_ID_HEX_RE.test(value);
}

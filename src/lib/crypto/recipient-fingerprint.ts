import { createHash } from 'crypto';

/**
 * Stable fingerprint of an age recipient set: SHA-256 hex of the sorted,
 * de-duplicated `age1…` recipients. Order and repeated entries do not matter.
 * Not secret; records which keys an encrypted artifact was sealed for.
 */
export function recipientSetFingerprint(recipients: readonly string[]): string {
  const unique = [...new Set(recipients.map((item) => item.trim()).filter(Boolean))].sort();
  return createHash('sha256').update(unique.join('\n')).digest('hex');
}

/**
 * Optional capabilities a peer advertises in its status ping.
 *
 * Stored as a JSON array in `peers.remote_features`. A peer that omits
 * `features` clears the column, so a downgrade stops counting immediately.
 */

export const PEER_FEATURE_OBJECT_CHECK = 'object-check';

export const PEER_FEATURES_MAX_ITEMS = 16;
export const PEER_FEATURE_MAX_CHARS = 64;

/** Parse stored/announced features; malformed values are treated as none. */
export function parsePeerFeatures(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const value = entry.trim();
      if (!value || value.length > PEER_FEATURE_MAX_CHARS) continue;
      if (!out.includes(value)) out.push(value);
      if (out.length >= PEER_FEATURES_MAX_ITEMS) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Serialize the validated ping list; `null`/`undefined` clears the column. */
export function serializePeerFeatures(
  features: readonly string[] | null | undefined
): string | null {
  if (features == null) return null;
  const cleaned = parsePeerFeatures(JSON.stringify(features));
  return JSON.stringify(cleaned);
}

export function peerSupportsObjectCheck(
  peer: { remoteFeatures?: string | null } | null | undefined
): boolean {
  return parsePeerFeatures(peer?.remoteFeatures).includes(PEER_FEATURE_OBJECT_CHECK);
}

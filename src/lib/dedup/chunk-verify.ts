/**
 * Verify one stored chunk blob (gzip member or age-encrypted gzip member).
 *
 * Shared by verify, repair and GC repack so every caller applies the same
 * integrity rules. Never throws for bad data: failures come back as
 * `{ ok: false, reason }`.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import { CHUNKER_TAR_MEMBER_V1, CHUNKER_V1 } from './chunker';

const MAX_RAW_CHUNK_BYTES = Math.max(CHUNKER_V1.max, CHUNKER_TAR_MEMBER_V1.max);

export type VerifyStoredChunkOptions = {
  encrypted: boolean;
  /** Age identities required when `encrypted` is true. */
  identities?: readonly string[];
};

export type VerifyStoredChunkResult = { ok: true } | { ok: false; reason: string };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function verifyStoredChunk(
  id: string,
  blob: Uint8Array,
  options: VerifyStoredChunkOptions
): Promise<VerifyStoredChunkResult> {
  try {
    let gzipBytes: Uint8Array = blob;
    if (options.encrypted) {
      const identities = options.identities;
      if (!identities || identities.length === 0) {
        return {
          ok: false,
          reason: 'age identities are required to decrypt this chunk',
        };
      }
      const decrypter = new age.Decrypter();
      for (const identity of identities) decrypter.addIdentity(identity);
      const plain = await decrypter.decrypt(blob);
      gzipBytes = plain as Uint8Array;
    }
    const rawChunk = gunzipSync(gzipBytes, {
      maxOutputLength: MAX_RAW_CHUNK_BYTES,
    });
    if (!options.encrypted) {
      const digest = createHash('sha256').update(rawChunk).digest('hex');
      if (digest !== id) {
        return { ok: false, reason: `plaintext sha256 is ${digest}` };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: describeError(error) };
  }
}

/**
 * FastCDC content-defined chunking, v1 format.
 *
 * The chunk boundaries are part of the on-disk dedup format: a backup written
 * with these parameters is deduplicated against future runs only if the
 * algorithm and the 64 KiB minimum / 128 KiB average / 512 KiB maximum limits
 * stay byte-for-byte identical. Do not change them in place; introduce a new
 * algorithm id instead.
 */
import { createHash } from 'crypto';

export type ChunkerParams = {
  algorithm: string;
  /** Minimum chunk size in bytes (except the final chunk of a stream). */
  min: number;
  /** Average chunk size in bytes; must be a power of two. */
  avg: number;
  /** Maximum chunk size in bytes. */
  max: number;
};

export const CHUNKER_V1 = Object.freeze({
  algorithm: 'fastcdc-gear32-v1',
  min: 64 * 1024,
  avg: 128 * 1024,
  max: 512 * 1024,
} as const satisfies ChunkerParams);

/**
 * Tar-member chunking (format extension, additive): the same FastCDC v1 cut
 * logic as {@link CHUNKER_V1}, but every tar member (its header blocks,
 * including GNU 'L'/'K' long-name pseudo-members, plus data and padding) is
 * chunked independently with a forced cut at the member end, and the final
 * 1024-byte end-of-archive marker is its own last chunk. Unchanged files thus
 * yield identical chunks regardless of changes elsewhere in the archive.
 *
 * The parameters are frozen like v1: changing them requires a new algorithm id.
 */
export const CHUNKER_TAR_MEMBER_V1 = Object.freeze({
  algorithm: 'tar-member-fastcdc-v1',
  min: 64 * 1024,
  avg: 128 * 1024,
  max: 512 * 1024,
} as const satisfies ChunkerParams);

const SUPPORTED_ALGORITHMS: ReadonlySet<string> = new Set([
  CHUNKER_V1.algorithm,
  CHUNKER_TAR_MEMBER_V1.algorithm,
]);

/** Deterministic 32-bit gear table: first 4 bytes (BE) of sha256('lazybackup-gear-v1-' + i). */
const GEAR = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  GEAR[i] = createHash('sha256')
    .update(`lazybackup-gear-v1-${i}`)
    .digest()
    .readUInt32BE(0);
}

function topBits(n: number): number {
  return n >= 32 ? 0xffff_ffff : ~((1 << (32 - n)) - 1) >>> 0;
}

function computeMasks(params: ChunkerParams): { maskS: number; maskL: number } {
  if (!SUPPORTED_ALGORITHMS.has(params.algorithm)) {
    throw new Error(`Unsupported chunker algorithm: ${params.algorithm}`);
  }
  if (
    !Number.isInteger(params.min) ||
    !Number.isInteger(params.avg) ||
    !Number.isInteger(params.max) ||
    params.min < 1 ||
    params.avg <= 0 ||
    params.max < params.min ||
    params.avg < params.min ||
    params.avg > params.max
  ) {
    throw new Error('Invalid chunker parameters: expected 1 <= min <= avg <= max');
  }
  const bits = Math.round(Math.log2(params.avg));
  if (2 ** bits !== params.avg) {
    throw new Error('Invalid chunker parameters: avg must be a power of two');
  }
  if (bits - 2 < 1) {
    throw new Error('Invalid chunker parameters: avg is too small');
  }
  // FastCDC normalized chunking (level 2): a stricter mask before avg, a
  // looser one after it, so most chunks cluster around avg without long tails.
  return { maskS: topBits(bits + 2), maskL: topBits(bits - 2) };
}

/**
 * Split a byte stream into content-defined chunks (FastCDC GEAR32 v1).
 *
 * Each yielded Buffer is an independent copy owned by the caller (the internal
 * max-sized scratch buffer is reused). Feed order and piece size do not affect
 * the resulting chunks; only the concatenated bytes do.
 */
export async function* chunkStream(
  source: AsyncIterable<Uint8Array>,
  params: ChunkerParams = CHUNKER_V1
): AsyncGenerator<Buffer, void, void> {
  const { min, avg, max } = params;
  const { maskS, maskL } = computeMasks(params);

  // Fixed max-sized scratch buffer: no Buffer.concat per push, only copies.
  const buffer = Buffer.allocUnsafe(max);
  let length = 0;
  /** Bytes already hashed in the current pending chunk (cut-point skipping). */
  let scanned = 0;
  let h = 0;

  function* drainBuffer(eof: boolean): Generator<Buffer, void, void> {
    for (;;) {
      if (length === 0) return;
      if (length <= min) {
        if (!eof) return;
        // End of stream: a short tail is the final chunk, even if < min.
        const out = Buffer.allocUnsafe(length);
        buffer.copy(out, 0, 0, length);
        length = 0;
        scanned = 0;
        h = 0;
        yield out;
        return;
      }

      const limit = length < max ? length : max;
      let i = scanned > min ? scanned : min;
      let hash = h;
      const normal = avg < limit ? avg : limit;
      let cut = -1;

      // First min bytes are skipped (cut-point skipping); from min to avg a
      // stricter mask makes cuts rarer; from avg to max a looser mask makes
      // them more likely.
      for (; i < normal; i += 1) {
        hash = ((hash << 1) + GEAR[buffer[i]!]!) >>> 0;
        if ((hash & maskS) === 0) {
          cut = i + 1;
          break;
        }
      }
      if (cut < 0) {
        for (; i < limit; i += 1) {
          hash = ((hash << 1) + GEAR[buffer[i]!]!) >>> 0;
          if ((hash & maskL) === 0) {
            cut = i + 1;
            break;
          }
        }
      }
      if (cut < 0) {
        if (limit === max) {
          cut = max;
        } else if (eof) {
          cut = length;
        } else {
          scanned = i;
          h = hash;
          return;
        }
      }

      const out = Buffer.allocUnsafe(cut);
      buffer.copy(out, 0, 0, cut);
      yield out;
      length -= cut;
      if (length > 0) {
        buffer.copyWithin(0, cut, cut + length);
      }
      scanned = 0;
      h = 0;
    }
  }

  for await (const piece of source) {
    const data = piece instanceof Uint8Array ? piece : new Uint8Array(piece as ArrayBuffer);
    let offset = 0;
    while (offset < data.length) {
      const room = max - length;
      const remaining = data.length - offset;
      const take = remaining < room ? remaining : room;
      buffer.set(data.subarray(offset, offset + take), length);
      length += take;
      offset += take;
      // Scan only when the scratch buffer is full (or at EOF): keeping the
      // pending window max-sized avoids per-push scanning overhead and still
      // yields the exact same cuts.
      if (length === max) {
        yield* drainBuffer(false);
      }
    }
  }
  yield* drainBuffer(true);
}

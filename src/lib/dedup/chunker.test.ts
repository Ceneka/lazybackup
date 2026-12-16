import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { CHUNKER_V1, chunkStream } from './chunker';

function makeDeterministicData(size = 2 * 1024 * 1024 + 32768): Buffer {
  let state = 0x12345678;
  const nextByte = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  const out = Buffer.allocUnsafe(size);
  const text = Buffer.from('lazybackup dedup chunker deterministic text line 0123456789\n');
  let pos = 0;
  while (pos < size) {
    const mode = nextByte() % 4;
    if (mode === 0) {
      const len = Math.min(size - pos, 4096 + (nextByte() << 4));
      for (let i = 0; i < len; i += 1) out[pos++] = nextByte();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 2048 + nextByte() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = text[i % text.length]!;
    } else if (mode === 2) {
      const len = Math.min(size - pos, 1024 + nextByte() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + nextByte());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 31 + i) & 0xff;
    }
  }
  return out;
}

async function* chunksFrom(data: Buffer, pieceSize: number): AsyncGenerator<Buffer> {
  for await (const chunk of chunkStream(
    (async function* () {
      for (let offset = 0; offset < data.length; offset += pieceSize) {
        yield data.subarray(offset, Math.min(offset + pieceSize, data.length));
      }
    })()
  )) {
    yield chunk;
  }
}

const GOLDEN_DATA = makeDeterministicData();
const GOLDEN_SIZES = [
  172105, 291454, 198038, 90829, 131981, 155506, 177462, 135839, 194605, 141936,
  134937, 162433, 142795,
];

describe('FastCDC chunker v1', () => {
  test('exports the fixed v1 parameters', () => {
    expect(CHUNKER_V1).toEqual({
      algorithm: 'fastcdc-gear32-v1',
      min: 64 * 1024,
      avg: 128 * 1024,
      max: 512 * 1024,
    });
  });

  test('golden deterministic input produces the fixed chunk sizes', async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of chunksFrom(GOLDEN_DATA, GOLDEN_DATA.length)) {
      chunks.push(chunk);
    }
    expect(chunks.map((chunk) => chunk.length)).toEqual(GOLDEN_SIZES);
    expect(Buffer.concat(chunks).equals(GOLDEN_DATA)).toBe(true);
    expect(createHash('sha256').update(JSON.stringify(GOLDEN_SIZES)).digest('hex')).toBe(
      '2a49c53bf35de22d44c4602c67cf94b12157efb2807febc1bef839284caf80e4'
    );
  });

  test('invariants: min except last, max never exceeded, total matches input', async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of chunksFrom(GOLDEN_DATA, 4096)) chunks.push(chunk);
    expect(chunks.length).toBeGreaterThan(1);
    let total = 0;
    chunks.forEach((chunk, index) => {
      expect(Buffer.isBuffer(chunk)).toBe(true);
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(CHUNKER_V1.max);
      if (index < chunks.length - 1) {
        expect(chunk.length).toBeGreaterThanOrEqual(CHUNKER_V1.min);
      }
      total += chunk.length;
    });
    expect(total).toBe(GOLDEN_DATA.length);
  });

  test('feeding in pieces from 1 byte to 1 MiB yields identical chunks', async () => {
    const reference: string[] = [];
    for await (const chunk of chunksFrom(GOLDEN_DATA, 65536)) {
      reference.push(createHash('sha256').update(chunk).digest('hex'));
    }
    for (const pieceSize of [1, 7, 4096, 65536, 1024 * 1024]) {
      const ids: string[] = [];
      for await (const chunk of chunksFrom(GOLDEN_DATA, pieceSize)) {
        ids.push(createHash('sha256').update(chunk).digest('hex'));
      }
      expect(ids).toEqual(reference);
    }
  });

  test('input shorter than min is a single chunk and empty input emits nothing', async () => {
    const small = Buffer.from('short input');
    const chunks: Buffer[] = [];
    for await (const chunk of chunksFrom(small, 3)) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.equals(small)).toBe(true);

    const empty: Buffer[] = [];
    for await (const chunk of chunkStream(
      (async function* () {
        // no bytes
      })()
    )) {
      empty.push(chunk);
    }
    expect(empty).toHaveLength(0);
  });
});

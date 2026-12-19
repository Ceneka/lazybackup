import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { CHUNKER_TAR_MEMBER_V1, CHUNKER_V1, chunkStream } from './chunker';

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
  yield* chunksFromWithParams(data, pieceSize, CHUNKER_V1);
}

async function* chunksFromWithParams(
  data: Buffer,
  pieceSize: number,
  params: typeof CHUNKER_V1 | typeof CHUNKER_TAR_MEMBER_V1
): AsyncGenerator<Buffer> {
  for await (const chunk of chunkStream(
    (async function* () {
      for (let offset = 0; offset < data.length; offset += pieceSize) {
        yield data.subarray(offset, Math.min(offset + pieceSize, data.length));
      }
    })(),
    params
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

  test('tar-member algorithm id accepts the same FastCDC params and rejects unknown ids', async () => {
    expect(CHUNKER_TAR_MEMBER_V1).toEqual({
      algorithm: 'tar-member-fastcdc-v1',
      min: 64 * 1024,
      avg: 128 * 1024,
      max: 512 * 1024,
    });
    const data = makeDeterministicData(300 * 1024);
    const ids = async (params = CHUNKER_TAR_MEMBER_V1) => {
      const out: string[] = [];
      for await (const chunk of chunksFromWithParams(data, 4096, params)) {
        out.push(createHash('sha256').update(chunk).digest('hex'));
      }
      return out;
    };
    const v1Ids = await ids(CHUNKER_V1);
    const memberIds = await ids(CHUNKER_TAR_MEMBER_V1);
    expect(memberIds).toEqual(v1Ids);
    await expect(
      ids({ ...CHUNKER_V1, algorithm: 'unknown-chunker' } as typeof CHUNKER_V1)
    ).rejects.toThrow(/Unsupported chunker algorithm/);
  });

  test('chunking each tar member independently forces a cut at every member end', async () => {
    const memberA = Buffer.alloc(300 * 1024);
    const memberB = Buffer.alloc(300 * 1024);
    for (let i = 0; i < memberA.length; i += 1) {
      memberA[i] = (i * 31 + 7) & 0xff;
      memberB[i] = (i * 17 + 3) & 0xff;
    }
    const chunkMember = async (bytes: Buffer): Promise<Buffer[]> => {
      const out: Buffer[] = [];
      for await (const chunk of chunkStream(
        (async function* () {
          yield bytes;
        })(),
        CHUNKER_TAR_MEMBER_V1
      )) {
        out.push(chunk);
      }
      return out;
    };
    const aChunks = await chunkMember(memberA);
    const bChunks = await chunkMember(memberB);
    expect(aChunks.length).toBeGreaterThan(0);
    expect(bChunks.length).toBeGreaterThan(0);
    expect(aChunks.at(-1)!.length).toBeLessThanOrEqual(CHUNKER_TAR_MEMBER_V1.max);
    expect(Buffer.concat(aChunks).equals(memberA)).toBe(true);
    expect(Buffer.concat(bChunks).equals(memberB)).toBe(true);

    // Two short members: each is its own single chunk even though together
    // they exceed min (chunking the concatenated stream would not force a cut).
    const shortA = Buffer.from('short member A');
    const shortB = Buffer.from('short member B');
    const shortChunks = async (bytes: Buffer) => {
      const out: Buffer[] = [];
      for await (const chunk of chunkStream(
        (async function* () {
          yield bytes;
        })(),
        CHUNKER_TAR_MEMBER_V1
      )) {
        out.push(chunk);
      }
      return out;
    };
    expect((await shortChunks(shortA)).map((c) => c.toString())).toEqual(['short member A']);
    expect((await shortChunks(shortB)).map((c) => c.toString())).toEqual(['short member B']);

    // Changing a neighbour member does not alter the chunks of an unchanged member.
    const big = Buffer.alloc(700 * 1024);
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 13 + 5) & 0xff;
    const beforeIds = (await chunkMember(big)).map((c) =>
      createHash('sha256').update(c).digest('hex')
    );
    const neighbour = Buffer.from('neighbour changed');
    await chunkMember(neighbour);
    const afterIds = (await chunkMember(big)).map((c) =>
      createHash('sha256').update(c).digest('hex')
    );
    expect(afterIds).toEqual(beforeIds);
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

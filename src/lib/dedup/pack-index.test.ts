import { describe, expect, test } from 'bun:test';
import { MAX_STORED_CHUNK_BYTES } from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_INDEX_ENTRIES,
  MAX_PACK_BYTES,
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  assertPackId,
  assertPackRanges,
  assertSafeIndexName,
  indexEncryptionFromName,
  indexFileName,
  isEncryptedIndexName,
  isSafeIndexName,
  isSafePackFileName,
  isStoreTempFileName,
  packFileName,
  packIdFromIndexName,
  packIdFromPackFileName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
} from './pack-index';

const PACK_ID = 'a'.repeat(64);
const PACK_ID_B = 'b'.repeat(64);
const ID_A = '1'.repeat(64);
const ID_B = '2'.repeat(64);

function validIndex(overrides: Partial<ChunkIndex> = {}): ChunkIndex {
  return {
    format: PACK_INDEX_FORMAT,
    version: PACK_INDEX_VERSION,
    pack: PACK_ID,
    packSize: 50,
    encryption: 'none',
    chunks: [
      [ID_A, 0, 20],
      [ID_B, 20, 30],
    ],
    ...overrides,
  };
}

describe('pack/index name helpers', () => {
  test('pack and index names', () => {
    expect(packFileName(PACK_ID)).toBe(`${PACK_ID}.pack`);
    expect(indexFileName(PACK_ID, false)).toBe(`${PACK_ID}.idx`);
    expect(indexFileName(PACK_ID, true)).toBe(`${PACK_ID}.idx.age`);
    expect(isSafePackFileName(`${PACK_ID}.pack`)).toBe(true);
    expect(isSafePackFileName(`${PACK_ID}.pack.tmp`)).toBe(false);
    expect(packIdFromPackFileName(`${PACK_ID}.pack`)).toBe(PACK_ID);
    expect(packIdFromPackFileName(`${PACK_ID}.idx`)).toBeNull();
    expect(isSafeIndexName(`${PACK_ID}.idx`)).toBe(true);
    expect(isSafeIndexName(`${PACK_ID}.idx.age`)).toBe(true);
    expect(isSafeIndexName(`../${PACK_ID}.idx`)).toBe(false);
    expect(isSafeIndexName(`${PACK_ID}.idx.tmp`)).toBe(false);
    expect(isEncryptedIndexName(`${PACK_ID}.idx`)).toBe(false);
    expect(isEncryptedIndexName(`${PACK_ID}.idx.age`)).toBe(true);
    expect(packIdFromIndexName(`${PACK_ID}.idx.age`)).toBe(PACK_ID);
    expect(indexEncryptionFromName(`${PACK_ID}.idx`)).toBe('none');
    expect(indexEncryptionFromName(`${PACK_ID}.idx.age`)).toBe('age');
    expect(indexEncryptionFromName('nope')).toBeNull();
    expect(isStoreTempFileName('.tmp-abc123')).toBe(true);
    expect(isStoreTempFileName('abc.tmp')).toBe(false);
    expect(isStoreTempFileName('.tmp-')).toBe(false);
  });

  test('name validation rejects unsafe values', () => {
    expect(() => assertPackId(PACK_ID.toUpperCase())).toThrow(/Invalid pack id/);
    expect(() => assertPackId('../' + PACK_ID)).toThrow(/Invalid pack id/);
    expect(() => packFileName('short')).toThrow(/Invalid pack id/);
    expect(() => indexFileName('short', false)).toThrow(/Invalid pack id/);
    expect(() => assertSafeIndexName(`../${PACK_ID}.idx`)).toThrow(
      /Invalid chunk index name/
    );
    expect(() => assertSafeIndexName(`${PACK_ID}.idx.extra`)).toThrow(
      /Invalid chunk index name/
    );
  });

  test('pack range request validation caps single range and batch', () => {
    expect(
      assertPackRanges([
        { offset: 0, length: 10 },
        { offset: 10, length: 5 },
      ])
    ).toBe(15);
    expect(() => assertPackRanges([{ offset: 0, length: 0 }])).toThrow(
      /Invalid pack range length/
    );
    expect(() => assertPackRanges([{ offset: -1, length: 1 }])).toThrow(
      /Invalid pack range offset/
    );
    expect(() =>
      assertPackRanges([{ offset: 0, length: MAX_PACK_BYTES + 1 }])
    ).toThrow(/exceeds maximum/);
    expect(() =>
      assertPackRanges([{ offset: MAX_PACK_BYTES, length: 1 }])
    ).toThrow(/exceeds maximum pack size/);
    expect(() =>
      assertPackRanges([
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
      ])
    ).toThrow(/batch exceeds maximum/);
  });
});

describe('chunk index parser', () => {
  test('roundtrips a valid plain and encrypted index', () => {
    const plain = validIndex();
    const parsed = parseChunkIndex(serializeChunkIndex(plain), {
      packId: PACK_ID,
      encryption: 'none',
    });
    expect(parsed).toEqual(plain);

    const encrypted = validIndex({ encryption: 'age' });
    const parsedEnc = parseChunkIndex(serializeChunkIndex(encrypted), {
      packId: PACK_ID,
      encryption: 'age',
    });
    expect(parsedEnc).toEqual(encrypted);
  });

  test('rejects unknown fields, wrong version/format and malformed JSON', () => {
    const raw = JSON.parse(serializeChunkIndex(validIndex()).toString('utf8'));
    const rejects = (mutate: (value: any) => void) => {
      const copy = structuredClone(raw);
      mutate(copy);
      expect(() =>
        parseChunkIndex(JSON.stringify(copy), { packId: PACK_ID, encryption: 'none' })
      ).toThrow(/Invalid chunk index/);
    };
    rejects((v) => {
      v.extra = true;
    });
    rejects((v) => {
      v.version = 2;
    });
    rejects((v) => {
      v.format = 'other';
    });
    expect(() =>
      parseChunkIndex('{not json', { packId: PACK_ID, encryption: 'none' })
    ).toThrow(/Invalid chunk index/);
    expect(() =>
      parseChunkIndex('[]', { packId: PACK_ID, encryption: 'none' })
    ).toThrow(/Invalid chunk index/);
  });

  test('rejects non-contiguous and overlapping offsets', () => {
    expect(() =>
      parseChunkIndex(
        JSON.stringify(validIndex({ chunks: [[ID_A, 0, 10], [ID_B, 12, 38]] })),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/contiguous/);
    expect(() =>
      parseChunkIndex(
        JSON.stringify(validIndex({ chunks: [[ID_A, 5, 10], [ID_B, 15, 35]] })),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/contiguous/);
    expect(() =>
      parseChunkIndex(
        JSON.stringify(validIndex({ chunks: [[ID_A, 0, 30], [ID_B, 20, 30]] })),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/contiguous/);
  });

  test('rejects wrong packSize, duplicate ids and invalid lengths', () => {
    expect(() =>
      parseChunkIndex(JSON.stringify(validIndex({ packSize: 49 })), {
        packId: PACK_ID,
        encryption: 'none',
      })
    ).toThrow(/packSize/);
    expect(() =>
      parseChunkIndex(
        JSON.stringify(validIndex({ chunks: [[ID_A, 0, 20], [ID_A, 20, 30]] })),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/duplicate chunk id/);
    expect(() =>
      parseChunkIndex(
        JSON.stringify(validIndex({ chunks: [[ID_A, 0, 0], [ID_B, 0, 50]] })),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/Invalid chunk index/);
    expect(() =>
      parseChunkIndex(
        JSON.stringify(
          validIndex({
            chunks: [[ID_A, 0, MAX_STORED_CHUNK_BYTES + 1]],
            packSize: MAX_STORED_CHUNK_BYTES + 1,
          })
        ),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/Invalid chunk index/);
  });

  test('rejects pack id mismatch, suffix/encryption mismatch and wrong-name packs', () => {
    const plainBytes = serializeChunkIndex(validIndex());
    expect(() =>
      parseChunkIndex(plainBytes, { packId: PACK_ID_B, encryption: 'none' })
    ).toThrow(/does not match file name pack id/);
    expect(() =>
      parseChunkIndex(plainBytes, { packId: PACK_ID, encryption: 'age' })
    ).toThrow(/encryption "none" does not match suffix "age"/);
    const ageBytes = serializeChunkIndex(validIndex({ encryption: 'age' }));
    expect(() =>
      parseChunkIndex(ageBytes, { packId: PACK_ID, encryption: 'none' })
    ).toThrow(/encryption "age" does not match suffix "none"/);
  });

  test('rejects too many entries and oversized index input', () => {
    const tooMany: unknown[] = [];
    for (let i = 0; i < MAX_INDEX_ENTRIES + 1; i += 1) {
      tooMany.push([i.toString(16).padStart(64, '0'), i, 1]);
    }
    const raw = {
      ...validIndex(),
      packSize: MAX_INDEX_ENTRIES + 1,
      chunks: tooMany,
    };
    expect(() =>
      parseChunkIndex(JSON.stringify(raw), { packId: PACK_ID, encryption: 'none' })
    ).toThrow(/too many entries/);

    const oversized = ' '.repeat(MAX_INDEX_BYTES + 1);
    expect(() =>
      parseChunkIndex(oversized, { packId: PACK_ID, encryption: 'none' })
    ).toThrow(/exceeds maximum size/);
  });

  test('rejects packSize above MAX_PACK_BYTES', () => {
    expect(() =>
      parseChunkIndex(
        JSON.stringify(
          validIndex({
            chunks: [[ID_A, 0, 1]],
            packSize: MAX_PACK_BYTES + 1,
          })
        ),
        { packId: PACK_ID, encryption: 'none' }
      )
    ).toThrow(/Invalid chunk index/);
  });
});

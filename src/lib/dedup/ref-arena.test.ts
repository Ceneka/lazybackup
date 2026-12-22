import { describe, expect, test } from 'bun:test';
import { RefArena } from './ref-arena';

function record(index: number, recordBytes: number): Buffer {
  const out = Buffer.alloc(recordBytes);
  out.writeUInt32LE((index % 1000) + 1, 0);
  out.writeUInt32BE(index, 4);
  if (recordBytes > 36) out.writeUInt32BE(index ^ 0xffff, 36);
  return out;
}

function collect(arena: RefArena, start: number, count: number): Buffer {
  return Buffer.concat([...arena.segments(start, count)].map((s) => Buffer.from(s)));
}

describe('RefArena', () => {
  for (const recordBytes of [36, 68]) {
    test(`records survive page boundaries (${recordBytes}-byte refs)`, () => {
      const arena = new RefArena(recordBytes);
      const total = 32_768 * 2 + 100;
      const expected: Buffer[] = [];
      for (let i = 0; i < 1000; i += 1) {
        const r = record(i, recordBytes);
        expected.push(r);
        arena.push(r.readUInt32LE(0), r, 4, r, 36);
      }
      // Bulk append that spans two page boundaries.
      const bulk = Buffer.concat(
        Array.from({ length: total - 1000 }, (_, i) => record(1000 + i, recordBytes))
      );
      arena.pushRecords(bulk);
      expected.push(bulk);
      expect(arena.length).toBe(total);
      const all = Buffer.concat(expected);
      expect(collect(arena, 0, total).equals(all)).toBe(true);
      // A run straddling the first boundary comes back as two segments.
      const segments = [...arena.segments(32_768 - 3, 6)];
      expect(segments.map((s) => s.byteLength)).toEqual([3 * recordBytes, 3 * recordBytes]);
      expect(collect(arena, 32_768 - 3, 6).equals(all.subarray((32_768 - 3) * recordBytes, (32_768 + 3) * recordBytes))).toBe(true);
      expect(() => [...arena.segments(total - 1, 2)]).toThrow(/out of bounds/);
    });
  }

  test('truncate drops a tentative tail and later appends reuse the space', () => {
    const arena = new RefArena(36);
    for (let i = 0; i < 10; i += 1) {
      const r = record(i, 36);
      arena.push(r.readUInt32LE(0), r, 4, r, 4);
    }
    arena.truncate(4);
    const r = record(99, 36);
    arena.push(r.readUInt32LE(0), r, 4, r, 4);
    expect(arena.length).toBe(5);
    expect(collect(arena, 4, 1).equals(r)).toBe(true);
    expect(() => arena.truncate(6)).toThrow();
    expect(() => arena.pushRecords(Buffer.alloc(35))).toThrow(/whole records/);
  });
});

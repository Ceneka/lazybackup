import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'crypto';
import {
  CHUNK_ID_BYTES,
  ChunkTable,
  NO_VALUE,
  Uint32List,
  chunkIdToHex,
  compareChunkIds,
  hexToChunkId,
  writeChunkIdHex,
} from './chunk-table';

function idHex(seed: string | number): string {
  return createHash('sha256').update(String(seed)).digest('hex');
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = items.slice();
  let state = seed >>> 0 || 1;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('hex <-> binary chunk ids', () => {
  test('round trips and writes the same hex as Buffer', () => {
    for (let i = 0; i < 200; i += 1) {
      const bytes = randomBytes(CHUNK_ID_BYTES);
      const hex = bytes.toString('hex');
      const decoded = new Uint8Array(40);
      expect(hexToChunkId(hex, decoded, 3)).toBe(true);
      expect(chunkIdToHex(decoded, 3)).toBe(hex);
      const out = new Uint8Array(70);
      writeChunkIdHex(decoded, 3, out, 2);
      expect(Buffer.from(out.subarray(2, 66)).toString('latin1')).toBe(hex);
    }
  });

  test('accepts exactly ^[0-9a-f]{64}$', () => {
    const out = new Uint8Array(32);
    const valid = idHex('x');
    expect(hexToChunkId(valid, out)).toBe(true);
    for (const bad of [
      valid.toUpperCase(),
      valid.slice(1),
      `${valid}0`,
      `${valid.slice(0, 63)}g`,
      `${valid.slice(0, 63)} `,
      `${valid.slice(0, 62)}éa`,
      `${valid.slice(0, 63)}٠`,
      '',
    ]) {
      expect(hexToChunkId(bad, out)).toBe(false);
    }
    expect(hexToChunkId(123 as unknown as string, out)).toBe(false);
  });

  test('byte order equals hex string order', () => {
    const ids = Array.from({ length: 300 }, (_, i) => idHex(i));
    ids.push('0'.repeat(64), 'f'.repeat(64), `${'a'.repeat(63)}9`, `${'a'.repeat(63)}b`);
    const bytes = ids.map((hex) => Buffer.from(hex, 'hex'));
    for (let i = 0; i < ids.length; i += 7) {
      for (let j = 0; j < ids.length; j += 5) {
        const byString = ids[i]! < ids[j]! ? -1 : ids[i]! > ids[j]! ? 1 : 0;
        expect(Math.sign(compareChunkIds(bytes[i]!, 0, bytes[j]!, 0))).toBe(byString);
        // The repack tie-break used localeCompare on hex ids: same order.
        expect(Math.sign(ids[i]!.localeCompare(ids[j]!))).toBe(byString);
      }
    }
  });

  test('localeCompare orders index file names like their pack ids (scan order invariant)', () => {
    const names: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      const id = idHex(`pack${i}`);
      names.push(`${id}.idx`);
      if (i % 3 === 0) names.push(`${id}.idx.age`);
    }
    const byLocale = names.slice().sort((a, b) => a.localeCompare(b));
    const byCodeUnit = names.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(byLocale).toEqual(byCodeUnit);
  });
});

describe('ChunkTable', () => {
  test('empty table finds nothing', () => {
    const table = new ChunkTable();
    expect(table.size).toBe(0);
    expect(table.findHex(idHex(1))).toBe(-1);
    expect(table.findHex('not hex')).toBe(-1);
    expect(table.find(new Uint8Array(32))).toBe(-1);
    expect(() => table.keyHex(0)).toThrow();
    expect(() => table.insertHex('ZZ')).toThrow(/Invalid chunk id/);
  });

  test('insert is idempotent and columns keep their fill and values across growth', () => {
    const table = new ChunkTable({ u32Columns: [NO_VALUE, 7], u8Columns: 1 });
    const ids = Array.from({ length: 50_000 }, (_, i) => idHex(i));
    for (let i = 0; i < ids.length; i += 1) {
      const entry = table.insertHex(ids[i]!);
      expect(table.inserted).toBe(true);
      expect(entry).toBe(i);
      expect(table.getU32(0, entry)).toBe(NO_VALUE);
      expect(table.getU32(1, entry)).toBe(7);
      expect(table.getU8(0, entry)).toBe(0);
      table.setU32(1, entry, i * 3);
      table.setU8(0, entry, i & 0xff);
    }
    for (let i = 0; i < ids.length; i += 1) {
      expect(table.insertHex(ids[i]!)).toBe(i);
      expect(table.inserted).toBe(false);
    }
    expect(table.size).toBe(ids.length);
    for (let i = 0; i < ids.length; i += 97) {
      const entry = table.findHex(ids[i]!);
      expect(entry).toBe(i);
      expect(table.getU32(1, entry)).toBe(i * 3);
      expect(table.getU8(0, entry)).toBe(i & 0xff);
      expect(table.keyHex(entry)).toBe(ids[i]);
      const key = table.keyLocation(entry);
      expect(table.find(key.bytes, key.offset)).toBe(i);
      expect(table.keyEqualsBytes(entry, Buffer.from(ids[i]!, 'hex'))).toBe(true);
    }
    expect(table.findHex(idHex('absent'))).toBe(-1);
  });

  test('a duplicate keeps the smallest pack id under every insertion order', () => {
    // Same rule as landing/GC: an id in several packs resolves to the smallest
    // pack id, whatever order the (async) index workers deliver entries in.
    const packs = Array.from({ length: 12 }, (_, i) => idHex(`p${i}`));
    const entries: Array<[string, number]> = [];
    for (let i = 0; i < 400; i += 1) {
      const holders = new Set([i % 12, (i * 7) % 12, (i * 5 + 3) % 12]);
      for (const pack of holders) entries.push([idHex(`c${i}`), pack]);
    }
    const expected = new Map<string, string>();
    for (const [id, pack] of entries) {
      const current = expected.get(id);
      if (!current || packs[pack]! < current) expected.set(id, packs[pack]!);
    }
    for (let seed = 1; seed <= 6; seed += 1) {
      const table = new ChunkTable({ u32Columns: [NO_VALUE] });
      for (const [id, pack] of shuffled(entries, seed)) {
        const entry = table.insertHex(id);
        const current = table.getU32(0, entry);
        if (current === NO_VALUE || packs[pack]! < packs[current]!) table.setU32(0, entry, pack);
      }
      expect(table.size).toBe(expected.size);
      for (const [id, pack] of expected) {
        expect(packs[table.getU32(0, table.findHex(id))]).toBe(pack);
      }
    }
  });

  test('ids sharing a long prefix (or differing in one byte) stay fast and correct', () => {
    const table = new ChunkTable();
    const prefix = 'abcdef0123456789'.repeat(3) + 'abcdef0123456789'.slice(0, 12); // 60 hex chars
    const count = 65_536;
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) ids.push(prefix + i.toString(16).padStart(4, '0'));
    const lastByteOnly: string[] = [];
    for (let i = 0; i < 256; i += 1) {
      lastByteOnly.push(`${'7'.repeat(62)}${i.toString(16).padStart(2, '0')}`);
    }
    const started = performance.now();
    for (const id of [...ids, ...lastByteOnly]) table.insertHex(id);
    for (const id of ids) expect(table.findHex(id)).toBeGreaterThanOrEqual(0);
    const elapsed = performance.now() - started;
    expect(table.size).toBe(count + 256);
    for (let i = 0; i < 256; i += 1) expect(table.findHex(lastByteOnly[i]!)).toBe(count + i);
    // Quadratic probing chains would take minutes here; hashing all 32 bytes
    // with per-table keys keeps it linear.
    expect(elapsed).toBeLessThan(5_000);
  });

  test('a large table (1M ids) inserts and finds every id', () => {
    const table = new ChunkTable({ u32Columns: [0] });
    const count = 1_000_000;
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < count; i += 1) {
      view.setUint32(0, i * 2654435761);
      view.setUint32(28, i);
      table.setU32(0, table.insert(bytes), i);
    }
    expect(table.size).toBe(count);
    for (let i = 0; i < count; i += 9_973) {
      view.setUint32(0, i * 2654435761);
      view.setUint32(28, i);
      expect(table.getU32(0, table.find(bytes))).toBe(i);
    }
    view.setUint32(28, count + 1);
    expect(table.find(bytes)).toBe(-1);
  });

  test('compareKeys orders entries like their hex', () => {
    const table = new ChunkTable();
    const ids = Array.from({ length: 64 }, (_, i) => idHex(`k${i}`));
    for (const id of ids) table.insertHex(id);
    const sortedEntries = ids.map((_, i) => i).sort((a, b) => table.compareKeys(a, b));
    expect(sortedEntries.map((entry) => table.keyHex(entry))).toEqual(ids.slice().sort());
  });
});

describe('Uint32List', () => {
  test('grows across pages and keeps values', () => {
    const list = new Uint32List();
    for (let i = 0; i < 20_000; i += 1) list.push(i ^ 0x5a5a);
    expect(list.length).toBe(20_000);
    for (let i = 0; i < 20_000; i += 123) expect(list.get(i)).toBe(i ^ 0x5a5a);
  });
});

/**
 * Compact in-memory chunk id structures for landing, restore planning and GC.
 *
 * Chunk ids are 32-byte digests written as 64 lowercase hex characters on
 * disk. Keeping them as JS strings in `Set`/`Map` costs roughly 150–300 bytes
 * per chunk under Bun/JSC, which turns a 1 TB destination (~8M chunks) into
 * gigabytes of RAM. {@link ChunkTable} stores ids as raw bytes in fixed-size
 * pages with typed value columns and an open-addressing `Uint32Array` slot
 * array (load ≤ 0.5), so an entry costs 32 key bytes + its columns + 8–16 slot
 * bytes and no JS object or string.
 *
 * Lookups must not degrade on attacker-chosen ids (an id is the sha256 of user
 * data, so someone can brute-force ids that share a prefix): every table hashes
 * all 32 bytes with per-table random keys, so the bucket of an id cannot be
 * predicted from outside the process.
 *
 * Inserts are synchronous; async index-scan workers may call them in any order.
 * Callers that need a deterministic winner for duplicate ids (smallest pack id)
 * compare explicitly when an id is already present.
 */
import { randomBytes } from 'crypto';

export const CHUNK_ID_BYTES = 32;
const ID_WORDS = 8;
/** Value of an unset `Uint32` column cell (when the fill is NO_VALUE). */
export const NO_VALUE = 0xffffffff;

const PAGE_SHIFT = 13; // 8192 entries per page (256 KiB of keys)
const PAGE_ENTRIES = 1 << PAGE_SHIFT;
const PAGE_MASK = PAGE_ENTRIES - 1;
const MIN_SLOTS = 16;
/** Hard cap: entry indexes and slot values must fit a Uint32 (minus the 0 marker). */
const MAX_ENTRIES = 0x7fffffff;

const HEX_VALUES = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i += 1) table[48 + i] = i;
  for (let i = 0; i < 6; i += 1) table[97 + i] = 10 + i;
  return table;
})();

const HEX_CHAR_CODES = (() => {
  const digits = '0123456789abcdef';
  const table = new Uint8Array(512);
  for (let b = 0; b < 256; b += 1) {
    table[b * 2] = digits.charCodeAt(b >> 4);
    table[b * 2 + 1] = digits.charCodeAt(b & 15);
  }
  return table;
})();

/**
 * Decode a 64-character lowercase hex id into `out[outOffset..+32]`. Returns
 * false (leaving `out` partly written) for anything else, matching the
 * `^[0-9a-f]{64}$` rule used by the manifest and index schemas.
 */
export function hexToChunkId(hex: string, out: Uint8Array, outOffset = 0): boolean {
  if (typeof hex !== 'string' || hex.length !== 64) return false;
  for (let i = 0; i < CHUNK_ID_BYTES; i += 1) {
    const hiCode = hex.charCodeAt(i * 2);
    const loCode = hex.charCodeAt(i * 2 + 1);
    if (hiCode >= 128 || loCode >= 128) return false;
    const hi = HEX_VALUES[hiCode]!;
    const lo = HEX_VALUES[loCode]!;
    if (hi < 0 || lo < 0) return false;
    out[outOffset + i] = (hi << 4) | lo;
  }
  return true;
}

/** Lowercase hex of the 32-byte id at `bytes[offset..]`. */
export function chunkIdToHex(bytes: Uint8Array, offset = 0): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset + offset, CHUNK_ID_BYTES).toString('hex');
}

/** Write the 64 ASCII hex characters of the id at `bytes[offset..]` into `out[outOffset..]`. */
export function writeChunkIdHex(
  bytes: Uint8Array,
  offset: number,
  out: Uint8Array,
  outOffset: number
): void {
  for (let i = 0; i < CHUNK_ID_BYTES; i += 1) {
    const b = bytes[offset + i]! * 2;
    out[outOffset + i * 2] = HEX_CHAR_CODES[b]!;
    out[outOffset + i * 2 + 1] = HEX_CHAR_CODES[b + 1]!;
  }
}

/** Byte-wise comparison of two ids (same order as comparing their lowercase hex). */
export function compareChunkIds(
  a: Uint8Array,
  aOffset: number,
  b: Uint8Array,
  bOffset: number
): number {
  for (let i = 0; i < CHUNK_ID_BYTES; i += 1) {
    const diff = a[aOffset + i]! - b[bOffset + i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function randomWords(count: number): Uint32Array {
  // Copy first: a pooled Buffer may not be 4-byte aligned.
  return new Uint32Array(Uint8Array.from(randomBytes(count * 4)).buffer);
}

export type ChunkTableOptions = {
  /** Fill value of each `Uint32` column for a new entry (one per column). */
  u32Columns?: readonly number[];
  /** Number of `Uint8` columns (zero-filled for a new entry). */
  u8Columns?: number;
  /** Expected entry count: pre-sizes the slot array to avoid rehashing. */
  expectedEntries?: number;
};

/**
 * Insert-only hash table keyed by 32-byte chunk ids. Entries are numbered
 * 0..size-1 in insertion order; values live in typed columns addressed by the
 * entry number.
 */
export class ChunkTable {
  private keyPages: Uint32Array[] = [];
  private keyBytePages: Uint8Array[] = [];
  private readonly u32Pages: Uint32Array[][];
  private readonly u32Fill: number[];
  private readonly u8Pages: Uint8Array[][];
  private slots: Uint32Array;
  private slotMask: number;
  private count = 0;
  private readonly seed: number;
  private readonly wordKeys: Uint32Array;
  private readonly scratchBytes = new Uint8Array(CHUNK_ID_BYTES);
  private readonly scratchWords = new Uint32Array(this.scratchBytes.buffer);
  /** True when the last insert*() call added a new entry. */
  inserted = false;

  constructor(options: ChunkTableOptions = {}) {
    this.u32Fill = [...(options.u32Columns ?? [])].map((value) => value >>> 0);
    this.u32Pages = this.u32Fill.map(() => []);
    this.u8Pages = Array.from({ length: options.u8Columns ?? 0 }, () => []);
    const keys = randomWords(ID_WORDS + 1);
    this.seed = keys[ID_WORDS]!;
    this.wordKeys = keys.subarray(0, ID_WORDS);
    let slotCount = MIN_SLOTS;
    const expected = Math.max(0, Math.floor(options.expectedEntries ?? 0));
    while (slotCount < expected * 2 && slotCount < 0x40000000) slotCount *= 2;
    this.slots = new Uint32Array(slotCount);
    this.slotMask = slotCount - 1;
  }

  get size(): number {
    return this.count;
  }

  private hashWords(words: Uint32Array, base: number): number {
    const keys = this.wordKeys;
    let h = this.seed;
    for (let k = 0; k < ID_WORDS; k += 1) {
      h = Math.imul(h ^ words[base + k]! ^ keys[k]!, 0x9e3779b1);
      h ^= h >>> 15;
    }
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }

  private keyEquals(entry: number, words: Uint32Array): boolean {
    const page = this.keyPages[entry >>> PAGE_SHIFT]!;
    const base = (entry & PAGE_MASK) * ID_WORDS;
    for (let k = 0; k < ID_WORDS; k += 1) {
      if (page[base + k] !== words[k]) return false;
    }
    return true;
  }

  /** Slot position of the scratch key, or of the empty slot where it belongs. */
  private probe(words: Uint32Array): number {
    let slot = this.hashWords(words, 0) & this.slotMask;
    const slots = this.slots;
    for (;;) {
      const value = slots[slot]!;
      if (value === 0 || this.keyEquals(value - 1, words)) return slot;
      slot = (slot + 1) & this.slotMask;
    }
  }

  private loadScratch(bytes: Uint8Array, offset: number): void {
    if (offset < 0 || offset + CHUNK_ID_BYTES > bytes.byteLength) {
      throw new Error('Chunk id must be 32 bytes');
    }
    this.scratchBytes.set(bytes.subarray(offset, offset + CHUNK_ID_BYTES));
  }

  /** Entry number of the id at `bytes[offset..+32]`, or -1. */
  find(bytes: Uint8Array, offset = 0): number {
    this.loadScratch(bytes, offset);
    const value = this.slots[this.probe(this.scratchWords)]!;
    return value === 0 ? -1 : value - 1;
  }

  /** Entry number of a 64-char lowercase hex id, or -1 (also for invalid hex). */
  findHex(hex: string): number {
    if (!hexToChunkId(hex, this.scratchBytes, 0)) return -1;
    const value = this.slots[this.probe(this.scratchWords)]!;
    return value === 0 ? -1 : value - 1;
  }

  /** Find or add the id; `inserted` tells which. Returns the entry number. */
  insert(bytes: Uint8Array, offset = 0): number {
    this.loadScratch(bytes, offset);
    return this.insertScratch();
  }

  /** Find or add a 64-char lowercase hex id (throws on invalid hex). */
  insertHex(hex: string): number {
    if (!hexToChunkId(hex, this.scratchBytes, 0)) {
      throw new Error(`Invalid chunk id: ${JSON.stringify(hex)}`);
    }
    return this.insertScratch();
  }

  private insertScratch(): number {
    const words = this.scratchWords;
    let slot = this.probe(words);
    const existing = this.slots[slot]!;
    if (existing !== 0) {
      this.inserted = false;
      return existing - 1;
    }
    if ((this.count + 1) * 2 > this.slots.length) {
      this.grow();
      slot = this.probe(words);
    }
    const entry = this.count;
    if (entry >= MAX_ENTRIES) throw new Error('Chunk table is full');
    const pageIndex = entry >>> PAGE_SHIFT;
    if (pageIndex === this.keyPages.length) this.addPage();
    const within = entry & PAGE_MASK;
    this.keyPages[pageIndex]!.set(words, within * ID_WORDS);
    this.count += 1;
    this.slots[slot] = entry + 1;
    this.inserted = true;
    return entry;
  }

  private addPage(): void {
    const keyPage = new Uint32Array(PAGE_ENTRIES * ID_WORDS);
    this.keyPages.push(keyPage);
    this.keyBytePages.push(new Uint8Array(keyPage.buffer));
    for (let c = 0; c < this.u32Pages.length; c += 1) {
      const page = new Uint32Array(PAGE_ENTRIES);
      if (this.u32Fill[c] !== 0) page.fill(this.u32Fill[c]!);
      this.u32Pages[c]!.push(page);
    }
    for (const pages of this.u8Pages) pages.push(new Uint8Array(PAGE_ENTRIES));
  }

  private grow(): void {
    const next = this.slots.length * 2;
    if (next > 0x80000000) throw new Error('Chunk table is full');
    const slots = new Uint32Array(next);
    const mask = next - 1;
    for (let entry = 0; entry < this.count; entry += 1) {
      const page = this.keyPages[entry >>> PAGE_SHIFT]!;
      let slot = this.hashWords(page, (entry & PAGE_MASK) * ID_WORDS) & mask;
      while (slots[slot] !== 0) slot = (slot + 1) & mask;
      slots[slot] = entry + 1;
    }
    this.slots = slots;
    this.slotMask = mask;
  }

  getU32(column: number, entry: number): number {
    return this.u32Pages[column]![entry >>> PAGE_SHIFT]![entry & PAGE_MASK]!;
  }

  setU32(column: number, entry: number, value: number): void {
    this.u32Pages[column]![entry >>> PAGE_SHIFT]![entry & PAGE_MASK] = value;
  }

  getU8(column: number, entry: number): number {
    return this.u8Pages[column]![entry >>> PAGE_SHIFT]![entry & PAGE_MASK]!;
  }

  setU8(column: number, entry: number, value: number): void {
    this.u8Pages[column]![entry >>> PAGE_SHIFT]![entry & PAGE_MASK] = value;
  }

  /** The key bytes page and byte offset of an entry (no copy). */
  keyLocation(entry: number): { bytes: Uint8Array; offset: number } {
    return {
      bytes: this.keyBytePages[entry >>> PAGE_SHIFT]!,
      offset: (entry & PAGE_MASK) * CHUNK_ID_BYTES,
    };
  }

  keyHex(entry: number): string {
    this.assertEntry(entry);
    return chunkIdToHex(
      this.keyBytePages[entry >>> PAGE_SHIFT]!,
      (entry & PAGE_MASK) * CHUNK_ID_BYTES
    );
  }

  /** Write the entry's 64 hex characters into `out[outOffset..]`. */
  writeKeyHex(entry: number, out: Uint8Array, outOffset: number): void {
    writeChunkIdHex(
      this.keyBytePages[entry >>> PAGE_SHIFT]!,
      (entry & PAGE_MASK) * CHUNK_ID_BYTES,
      out,
      outOffset
    );
  }

  /** True when the entry's key equals `bytes[offset..+32]`. */
  keyEqualsBytes(entry: number, bytes: Uint8Array, offset = 0): boolean {
    const page = this.keyBytePages[entry >>> PAGE_SHIFT]!;
    return compareChunkIds(page, (entry & PAGE_MASK) * CHUNK_ID_BYTES, bytes, offset) === 0;
  }

  /** Byte order of two entries' keys (= order of their hex strings). */
  compareKeys(a: number, b: number): number {
    return compareChunkIds(
      this.keyBytePages[a >>> PAGE_SHIFT]!,
      (a & PAGE_MASK) * CHUNK_ID_BYTES,
      this.keyBytePages[b >>> PAGE_SHIFT]!,
      (b & PAGE_MASK) * CHUNK_ID_BYTES
    );
  }

  private assertEntry(entry: number): void {
    if (!Number.isInteger(entry) || entry < 0 || entry >= this.count) {
      throw new Error(`Chunk table entry out of range: ${entry}`);
    }
  }
}

/** Growable list of `Uint32` values in fixed pages (no copy on growth). */
export class Uint32List {
  private pages: Uint32Array[] = [];
  private count = 0;

  get length(): number {
    return this.count;
  }

  push(value: number): void {
    const pageIndex = this.count >>> PAGE_SHIFT;
    if (pageIndex === this.pages.length) this.pages.push(new Uint32Array(PAGE_ENTRIES));
    this.pages[pageIndex]![this.count & PAGE_MASK] = value;
    this.count += 1;
  }

  get(index: number): number {
    return this.pages[index >>> PAGE_SHIFT]![index & PAGE_MASK]!;
  }
}

/** Parsed JSON bytes between two collection hints (see {@link createParseGarbageHint}). */
export const PARSE_GARBAGE_HINT_BYTES = 32 * 1024 * 1024;

/**
 * Manifests and indexes are JSON: parsing one creates a string and an array
 * per chunk that die right after their ids were folded into a table. JSC
 * collects that garbage lazily, so scanning many large manifests/indexes can
 * pile up far more garbage than the live tables. The returned function counts
 * parsed bytes and asks Bun for a full collection every `thresholdBytes`
 * (no-op outside Bun), bounding the pile to about one threshold's worth.
 */
export function createParseGarbageHint(
  thresholdBytes = PARSE_GARBAGE_HINT_BYTES
): (parsedBytes: number) => void {
  let pending = 0;
  return (parsedBytes: number) => {
    pending += parsedBytes;
    if (pending < thresholdBytes) return;
    pending = 0;
    const bun = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun;
    bun?.gc?.(true);
  };
}

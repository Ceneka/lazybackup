/**
 * Differential tests: the allocation-light fast paths must accept exactly what
 * the Zod schemas accept (index + manifest parsing) and the direct manifest
 * writer must be byte-identical to `serializeChunkManifest`.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import {
  MAX_MANIFEST_CHUNKS,
  chunkManifestSchema,
  parseChunkManifest,
  serializeChunkManifest,
  serializeChunkManifestFromIds,
  type ChunkManifest,
} from './manifest';
import {
  MAX_INDEX_ENTRIES,
  MAX_PACK_BYTES,
  isValidPackIndexFast,
  packIndexSchema,
  parseChunkIndex,
} from './pack-index';
import { MAX_STORED_CHUNK_BYTES } from './manifest';

function idHex(seed: string | number): string {
  return createHash('sha256').update(String(seed)).digest('hex');
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function validIndex(r: () => number): Record<string, unknown> {
  const count = 1 + Math.floor(r() * 12);
  const chunks: unknown[] = [];
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    const length = 1 + Math.floor(r() * 5000);
    chunks.push([idHex(`${r()}`), offset, length]);
    offset += length;
  }
  return {
    format: 'lazybackup-chunk-index',
    version: 1,
    pack: idHex(`pack${r()}`),
    packSize: offset,
    encryption: r() < 0.5 ? 'none' : 'age',
    chunks,
  };
}

const ODD_VALUES: unknown[] = [
  null,
  true,
  'x',
  '',
  -1,
  -0,
  0,
  1,
  1.5,
  2 ** 53,
  Number.MAX_SAFE_INTEGER,
  MAX_PACK_BYTES,
  MAX_PACK_BYTES + 1,
  MAX_STORED_CHUNK_BYTES,
  MAX_STORED_CHUNK_BYTES + 1,
  [],
  {},
  [1, 2],
  'lazybackup-chunk-index',
  'none',
  'age',
  'AGE',
  idHex('odd'),
  idHex('odd').toUpperCase(),
];

/** One random structural/type mutation of a JSON value tree. */
function mutate(value: Record<string, unknown>, r: () => number): unknown {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
  const out = clone(value) as Record<string, unknown>;
  const chunks = (Array.isArray(out.chunks) ? out.chunks : []).filter(
    (entry): entry is unknown[] => Array.isArray(entry)
  );
  let kind = Math.floor(r() * 16);
  if (chunks.length === 0 && [3, 4, 5, 6, 7, 9, 12, 13].includes(kind)) kind = 1;
  if (kind === 7 || kind === 13) {
    if (!Array.isArray(out.chunks) || out.chunks.length !== chunks.length) kind = 1;
  }
  switch (kind) {
    case 0:
      delete out[pick(Object.keys(out))];
      break;
    case 1:
      out[pick(Object.keys(out))] = pick(ODD_VALUES);
      break;
    case 2:
      out[pick(['extra', '__proto__', 'constructor', 'chunks2'])] = 1;
      break;
    case 3: {
      const entry = pick(chunks);
      entry[Math.floor(r() * 3)] = pick(ODD_VALUES);
      break;
    }
    case 4:
      pick(chunks).push(pick(ODD_VALUES));
      break;
    case 5:
      pick(chunks).pop();
      break;
    case 6:
      (out.chunks as unknown[]).push(clone(pick(chunks))); // duplicate id + broken contiguity
      break;
    case 7: {
      // Duplicate id with a correct offset chain.
      const last = chunks[chunks.length - 1]!;
      const end = (last[1] as number) + (last[2] as number);
      (out.chunks as unknown[]).push([chunks[0]![0], end, 10]);
      out.packSize = end + 10;
      break;
    }
    case 8:
      out.packSize = (out.packSize as number) + pick([-1, 1, 0.5]);
      break;
    case 9:
      if (Array.isArray(out.chunks)) out.chunks.reverse();
      break;
    case 10:
      out.chunks = [];
      break;
    case 11:
      out.chunks = pick(ODD_VALUES);
      break;
    case 12: {
      const entry = pick(chunks);
      entry[0] = String(entry[0]).slice(0, 63) + pick(['G', 'A', ' ', '0', 'é']);
      break;
    }
    case 13: {
      const index = Math.floor(r() * chunks.length);
      (out.chunks as unknown[])[index] = { 0: chunks[index]![0], 1: chunks[index]![1], 2: chunks[index]![2] };
      break;
    }
    case 14:
      return pick([null, [], 'index', 3, [out]]);
    default:
      out.version = pick([1, 2, '1', 1.0, -0]);
  }
  return out;
}

function zodIndexOutcome(raw: unknown): { ok: true; data: unknown } | { ok: false } {
  const result = packIndexSchema.safeParse(raw);
  return result.success ? { ok: true, data: result.data } : { ok: false };
}

describe('fast pack index validation vs packIndexSchema', () => {
  test('never accepts what the schema refuses; agrees on valid indexes', () => {
    const r = prng(42);
    let fastAccepted = 0;
    let zodOnly = 0;
    for (let i = 0; i < 6000; i += 1) {
      const base = validIndex(r);
      let raw: unknown = i % 4 === 0 ? base : mutate(base, r);
      if (i % 9 === 0 && raw && typeof raw === 'object' && !Array.isArray(raw)) {
        raw = mutate(raw as Record<string, unknown>, r);
      }
      // JSON round trip: parseChunkIndex only ever sees JSON.parse output.
      raw = JSON.parse(JSON.stringify(raw) ?? 'null');
      const zod = zodIndexOutcome(raw);
      const fast = isValidPackIndexFast(raw);
      if (fast) {
        fastAccepted += 1;
        expect(zod.ok).toBe(true);
        expect(raw).toEqual((zod as { data: unknown }).data);
      } else if (zod.ok) {
        zodOnly += 1;
      }
    }
    expect(fastAccepted).toBeGreaterThan(1500);
    // Strictness only on inputs JSON cannot express the same way (e.g. -0).
    expect(zodOnly).toBeLessThan(100);
  });

  test('parseChunkIndex returns the same data or the same error as the schema path', () => {
    const r = prng(7);
    for (let i = 0; i < 1500; i += 1) {
      const base = validIndex(r);
      const raw = i % 3 === 0 ? base : mutate(base, r);
      const text = JSON.stringify(raw) ?? 'null';
      const packId = (base.pack as string) ?? idHex('p');
      const encryption = (base.encryption as 'none' | 'age') ?? 'none';
      let fastResult: unknown;
      let fastError: string | null = null;
      try {
        fastResult = parseChunkIndex(text, { packId, encryption });
      } catch (error) {
        fastError = (error as Error).message;
      }
      // Reference: the pre-change implementation (schema only).
      let refResult: unknown;
      let refError: string | null = null;
      try {
        const parsed = JSON.parse(text);
        const result = packIndexSchema.safeParse(parsed);
        if (!result.success) {
          throw new Error(
            `Invalid chunk index: ${result.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`
          );
        }
        if (result.data.pack !== packId) {
          throw new Error(
            `Invalid chunk index: pack ${result.data.pack} does not match file name pack id ${packId}`
          );
        }
        if (result.data.encryption !== encryption) {
          throw new Error(
            `Invalid chunk index: encryption "${result.data.encryption}" does not match suffix "${encryption}"`
          );
        }
        refResult = result.data;
      } catch (error) {
        refError = (error as Error).message;
      }
      if (Array.isArray((raw as { chunks?: unknown })?.chunks) && ((raw as { chunks: unknown[] }).chunks.length > MAX_INDEX_ENTRIES)) {
        continue;
      }
      expect(fastError).toBe(refError);
      if (!refError) expect(fastResult).toEqual(refResult);
    }
  });

  test('accepts a maximal index (65,536 entries)', () => {
    const chunks: [string, number, number][] = [];
    for (let i = 0; i < MAX_INDEX_ENTRIES; i += 1) chunks.push([idHex(i), i * 10, 10]);
    const raw = JSON.parse(
      JSON.stringify({
        format: 'lazybackup-chunk-index',
        version: 1,
        pack: idHex('big'),
        packSize: MAX_INDEX_ENTRIES * 10,
        encryption: 'none',
        chunks,
      })
    );
    expect(isValidPackIndexFast(raw)).toBe(true);
    expect(packIndexSchema.safeParse(raw).success).toBe(true);
  });
});

function validManifest(r: () => number, count: number, encrypted: boolean): ChunkManifest {
  const chunks = Array.from({ length: count }, (_, i) => idHex(`${r()}:${i % Math.max(1, count - 2)}`));
  const packs = [...new Set(chunks.slice(0, Math.max(1, Math.floor(r() * count))).map((id) => idHex(`pk${id}`)))].sort();
  const base = {
    format: 'lazybackup-chunks' as const,
    version: 2 as const,
    createdAt: new Date(1_700_000_000_000 + Math.floor(r() * 1e9)).toISOString(),
    archive: r() < 0.3 ? `db-é中 "q" ${Math.floor(r() * 100)}.sql.gz` : 'volume.tar.gz',
    encoding: 'gzip-members' as const,
    encryption: encrypted ? ('age' as const) : null,
    chunker:
      r() < 0.5
        ? { algorithm: 'fastcdc-gear32-v1' as const, min: 65536, avg: 131072, max: 524288 }
        : { algorithm: 'tar-member-fastcdc-v1' as const, min: 65536, avg: 131072, max: 524288 },
    store: r() < 0.5 ? '.lazybackup-chunks' : '../.lazybackup-chunks',
    packs,
    chunks,
  };
  return encrypted
    ? { ...base, sealed: Buffer.from(`sealed${r()}`).toString('base64') }
    : { ...base, rawSize: Math.floor(r() * 1e9), contentSha256: idHex(`c${r()}`) };
}

describe('fast manifest parse vs chunkManifestSchema', () => {
  test('same result or same error for valid and mutated manifests', () => {
    const r = prng(99);
    let accepted = 0;
    for (let i = 0; i < 2500; i += 1) {
      const manifest = validManifest(r, 1 + Math.floor(r() * 40), r() < 0.3) as unknown as Record<string, unknown>;
      let raw: unknown = clone(manifest);
      if (i % 3 !== 0) {
        const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
        const target = raw as Record<string, unknown>;
        const chunks = target.chunks as unknown[];
        switch (Math.floor(r() * 10)) {
          case 0:
            chunks[Math.floor(r() * chunks.length)] = pick(ODD_VALUES);
            break;
          case 1:
            target.packs = [...(target.packs as string[]), ...chunks.map((id) => idHex(`x${id}`))].sort();
            break;
          case 2:
            target.chunks = [];
            break;
          case 3:
            delete target[pick(Object.keys(target))];
            break;
          case 4:
            target[pick(Object.keys(target))] = pick(ODD_VALUES);
            break;
          case 5:
            target.extra = 1;
            break;
          case 6:
            (target.packs as string[]).reverse().push((target.packs as string[])[0] ?? 'zz');
            break;
          case 7:
            target.chunks = pick(ODD_VALUES);
            break;
          case 8:
            target.sealed = 'not base64!';
            break;
          default:
            raw = pick([null, [], 'm', 1]);
        }
      }
      const text = JSON.stringify(raw) ?? 'null';
      let got: unknown;
      let gotError: string | null = null;
      try {
        got = parseChunkManifest(text);
      } catch (error) {
        gotError = (error as Error).message;
      }
      const ref = chunkManifestSchema.safeParse(JSON.parse(text));
      if (ref.success) {
        accepted += 1;
        expect(gotError).toBeNull();
        expect(got).toEqual(ref.data);
        expect(Object.keys(got as object)).toEqual(Object.keys(ref.data));
      } else {
        expect(gotError).toBe(
          `Invalid chunk manifest: ${ref.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')}`
        );
      }
    }
    expect(accepted).toBeGreaterThan(600);
  });
});

describe('serializeChunkManifestFromIds', () => {
  const source = (ids: string[]) => ({
    count: ids.length,
    hexAt: (index: number) => ids[index]!,
    writeHexAt: (index: number, out: Uint8Array, offset: number) => {
      out.set(Buffer.from(ids[index]!, 'latin1'), offset);
    },
  });

  test('is byte-identical to serializeChunkManifest', () => {
    const r = prng(5);
    for (let i = 0; i < 400; i += 1) {
      const count = i % 50 === 0 ? 5000 : 1 + Math.floor(r() * 30);
      const manifest = validManifest(r, count, r() < 0.4);
      const { chunks, ...header } = manifest;
      const expected = serializeChunkManifest(manifest);
      const actual = serializeChunkManifestFromIds(header, source(chunks));
      expect(actual.equals(expected)).toBe(true);
    }
  });

  test('validates the header like the schema (packs vs chunks, empty list)', () => {
    const r = prng(6);
    const manifest = validManifest(r, 3, false);
    const { chunks, ...header } = manifest;
    const tooManyPacks = { ...header, packs: [idHex(1), idHex(2), idHex(3), idHex(4)].sort() };
    expect(() => serializeChunkManifest({ ...tooManyPacks, chunks })).toThrow();
    expect(() => serializeChunkManifestFromIds(tooManyPacks, source(chunks))).toThrow(
      /packs cannot have more entries than chunks/
    );
    expect(() => serializeChunkManifestFromIds(header, source([]))).toThrow();
    expect(() =>
      serializeChunkManifestFromIds(header, { ...source(chunks), count: MAX_MANIFEST_CHUNKS + 1 })
    ).toThrow(/too many chunks/);
    expect(() =>
      serializeChunkManifestFromIds({ ...header, archive: 'a/b' }, source(chunks))
    ).toThrow();
  });
});

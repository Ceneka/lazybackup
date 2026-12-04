import { describe, expect, test } from 'bun:test';
import { OwnError } from './errors';
import { parseManifest } from './manifest';
import { partKey } from './layout';

const FOLDER = 'AbCdEfGhIjKlMnOp';
const VERSION = '20260101T030000Z-a1b2';
const SHA = 'a'.repeat(64);

/** A manifest as the backup writes it, with the optional uncompressed size left out or set. */
function manifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    clientId: 'client-1234567890ab',
    folderId: FOLDER,
    versionId: VERSION,
    label: 'Docs',
    sourcePath: '/home/alex/Documents',
    createdAt: '2026-01-01T03:00:00.000Z',
    plainBytes: 1000,
    tarSha256: SHA,
    parts: [{ n: 1, key: partKey(FOLDER, VERSION, 1), plainBytes: 1000, cipherBytes: 1100, sha256: SHA }],
    ...extra,
  };
}

const expectation = { folderId: FOLDER, versionId: VERSION };

describe('manifest: uncompressed size', () => {
  test('a manifest written before the size was recorded still parses, with no tarBytes', () => {
    const parsed = parseManifest(manifest(), expectation);
    expect(parsed.tarBytes).toBeUndefined();
    expect(parsed.plainBytes).toBe(1000);
  });

  test('a recorded uncompressed size is kept', () => {
    expect(parseManifest(manifest({ tarBytes: 10240 }), expectation).tarBytes).toBe(10240);
  });

  test('an uncompressed size that is not whole 512-byte tar blocks is refused as damaged', () => {
    for (const tarBytes of [10000, 1500, 0, -512, 1.5]) {
      let caught: unknown = null;
      try {
        parseManifest(manifest({ tarBytes }), expectation);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OwnError);
      expect((caught as OwnError).code).toBe('damaged');
    }
  });
});

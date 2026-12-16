import { describe, expect, test } from 'bun:test';
import { deriveChunkKey, keyedChunkId, plainChunkId } from './chunk-id';

describe('chunk ids', () => {
  test('plainChunkId is sha256 hex of the raw chunk', () => {
    expect(plainChunkId(Buffer.from('hello world'))).toBe(
      'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
    );
  });

  test('deriveChunkKey is HKDF-SHA256 folding scope and canonical recipient set into info', () => {
    const recipients = ['age1recipient'];
    const key = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', recipients);
    expect(key.length).toBe(32);
    expect(key.toString('hex')).toBe(
      '9ff748dd36982765a7bbe0abc978a4930a31eec656a833afd8a7abc3c348d6cd'
    );
    expect(
      deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', recipients).equals(key)
    ).toBe(true);
    expect(
      deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-2', recipients).equals(key)
    ).toBe(false);
    expect(
      deriveChunkKey('AGE-SECRET-KEY-1OTHERIDENTITY', 'config-1', recipients).equals(key)
    ).toBe(false);
    // A changed recipient set produces a new key (B1: recovery recipients).
    expect(
      deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', [
        'age1recipient',
        'age1recovery',
      ]).equals(key)
    ).toBe(false);
    // Canonical: order and duplicates do not matter.
    const a = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', [
      'age1b',
      'age1a',
    ]);
    const b = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', [
      'age1a',
      'age1b',
      'age1a',
    ]);
    expect(a.equals(b)).toBe(true);
  });

  test('keyedChunkId is HMAC-SHA256 hex and differs from the plain id', () => {
    const key = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1', [
      'age1recipient',
    ]);
    const id = keyedChunkId(key, Buffer.from('hello world'));
    expect(id).toBe('efd221d346be6ae36e5d1470a2f93f441e2f0ba1d6456b0194f622f6f1fedc68');
    expect(id).not.toBe(plainChunkId(Buffer.from('hello world')));
    expect(keyedChunkId(key, Buffer.from('hello world'))).toBe(id);
    expect(keyedChunkId(key, Buffer.from('hello worlds'))).not.toBe(id);
  });

  test('rejects missing identity/scope/recipients/key', () => {
    expect(() => deriveChunkKey('', 'config-1', ['age1a'])).toThrow();
    expect(() => deriveChunkKey('AGE-SECRET-KEY-1X', '', ['age1a'])).toThrow();
    expect(() => deriveChunkKey('AGE-SECRET-KEY-1X', 'config-1', [])).toThrow();
    expect(() =>
      deriveChunkKey('AGE-SECRET-KEY-1X', 'config-1', [''])
    ).toThrow();
    expect(() => keyedChunkId(new Uint8Array(), Buffer.from('x'))).toThrow();
  });
});

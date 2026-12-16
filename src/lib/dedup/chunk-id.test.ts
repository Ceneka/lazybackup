import { describe, expect, test } from 'bun:test';
import { deriveChunkKey, keyedChunkId, plainChunkId } from './chunk-id';

describe('chunk ids', () => {
  test('plainChunkId is sha256 hex of the raw chunk', () => {
    expect(plainChunkId(Buffer.from('hello world'))).toBe(
      'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
    );
  });

  test('deriveChunkKey is HKDF-SHA256 with fixed salt and scope as info', () => {
    const key = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1');
    expect(key.length).toBe(32);
    expect(key.toString('hex')).toBe(
      '5d679c6b2270dbdf3e7afc568046895570cd2d00447c14a900dbe1d254b03688'
    );
    expect(deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1').equals(key)).toBe(true);
    expect(deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-2').equals(key)).toBe(false);
    expect(
      deriveChunkKey('AGE-SECRET-KEY-1OTHERIDENTITY', 'config-1').equals(key)
    ).toBe(false);
  });

  test('keyedChunkId is HMAC-SHA256 hex and differs from the plain id', () => {
    const key = deriveChunkKey('AGE-SECRET-KEY-1TESTIDENTITY', 'config-1');
    const id = keyedChunkId(key, Buffer.from('hello world'));
    expect(id).toBe('bb429c24a60256347d5281ce05491070d037a53191a3993da61da3dc78358460');
    expect(id).not.toBe(plainChunkId(Buffer.from('hello world')));
    expect(keyedChunkId(key, Buffer.from('hello world'))).toBe(id);
    expect(keyedChunkId(key, Buffer.from('hello worlds'))).not.toBe(id);
  });

  test('rejects missing identity/scope/key', () => {
    expect(() => deriveChunkKey('', 'config-1')).toThrow();
    expect(() => deriveChunkKey('AGE-SECRET-KEY-1X', '')).toThrow();
    expect(() => keyedChunkId(new Uint8Array(), Buffer.from('x'))).toThrow();
  });
});

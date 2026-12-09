import { describe, expect, test } from 'bun:test';
import {
  assertLazybroStoreKey,
  decodeStoreCursor,
  effectiveStoreLimitBytes,
  encodeStoreCursor,
  isLazybroPeer,
  parseStoreListLimit,
  STORE_LIST_DEFAULT_LIMIT,
  STORE_LIST_MAX_LIMIT,
} from './store-policy';
import { PeerUploadLimitError } from './upload-limit';

const FOLDER = 'AbC_123-xyz9QRST'; // 16 chars
const VERSION = '20260102T030405Z-a1b2';

describe('LazyBro key allowlist', () => {
  const allowed = [
    `v1/f/${FOLDER}/${VERSION}/manifest.age`,
    `v1/f/${FOLDER}/${VERSION}/part-0000.age`,
    `v1/f/${FOLDER}/${VERSION}/part-9999.age`,
    `v1/k/${FOLDER}.age`,
  ];

  test.each(allowed)('accepts %s', (key) => {
    expect(() => assertLazybroStoreKey(key)).not.toThrow();
  });

  const refused = [
    '',
    'v1/f/short/' + VERSION + '/manifest.age',
    `v1/f/${FOLDER}/${VERSION}/part-000.age`,
    `v1/f/${FOLDER}/${VERSION}/part-00000.age`,
    `v1/f/${FOLDER}/${VERSION}/notes.txt`,
    `v1/f/${FOLDER}/2026-01-02/manifest.age`,
    `v1/f/${FOLDER}/${VERSION}/../manifest.age`,
    `/v1/f/${FOLDER}/${VERSION}/manifest.age`,
    `v1/f/${FOLDER}/${VERSION}/manifest.age/extra`,
    `v1/k/${FOLDER}.txt`,
    `v1/k/${FOLDER}/x.age`,
    `v2/f/${FOLDER}/${VERSION}/manifest.age`,
    'peers/other.age',
  ];

  test.each(refused)('refuses %j', (key) => {
    expect(() => assertLazybroStoreKey(key)).toThrow(PeerUploadLimitError);
    try {
      assertLazybroStoreKey(key);
    } catch (error) {
      expect((error as PeerUploadLimitError).status).toBe(400);
    }
  });

  test('a LazyBro peer is one without a remote base URL', () => {
    expect(isLazybroPeer({ remoteBaseUrl: '' })).toBe(true);
    expect(isLazybroPeer({ remoteBaseUrl: '   ' })).toBe(true);
    expect(isLazybroPeer({ remoteBaseUrl: 'https://friend.example' })).toBe(false);
  });
});

describe('effective store limit', () => {
  const GB = 1024 * 1024 * 1024;

  test('defaults to the agreed quota', () => {
    expect(effectiveStoreLimitBytes(10 * GB, null)).toBe(10 * GB);
    expect(effectiveStoreLimitBytes(10 * GB, undefined)).toBe(10 * GB);
  });

  test('owner cap lowers the quota', () => {
    expect(effectiveStoreLimitBytes(10 * GB, 2 * GB)).toBe(2 * GB);
  });

  test('a cap above the quota never raises it', () => {
    expect(effectiveStoreLimitBytes(10 * GB, 50 * GB)).toBe(10 * GB);
  });
});

describe('list paging helpers', () => {
  test('limit defaults and bounds', () => {
    expect(parseStoreListLimit(null)).toBe(STORE_LIST_DEFAULT_LIMIT);
    expect(parseStoreListLimit('')).toBe(STORE_LIST_DEFAULT_LIMIT);
    expect(parseStoreListLimit('25')).toBe(25);
    expect(parseStoreListLimit(String(STORE_LIST_MAX_LIMIT))).toBe(STORE_LIST_MAX_LIMIT);
    expect(() => parseStoreListLimit('0')).toThrow(PeerUploadLimitError);
    expect(() => parseStoreListLimit(String(STORE_LIST_MAX_LIMIT + 1))).toThrow(PeerUploadLimitError);
    expect(() => parseStoreListLimit('ten')).toThrow(PeerUploadLimitError);
  });

  test('cursor round-trips the last key and rejects junk', () => {
    const key = `v1/f/${FOLDER}/${VERSION}/part-0001.age`;
    const cursor = encodeStoreCursor(key);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeStoreCursor(cursor)).toBe(key);
    expect(() => decodeStoreCursor('not valid!')).toThrow(PeerUploadLimitError);
    expect(() => decodeStoreCursor('')).toThrow(PeerUploadLimitError);
  });
});

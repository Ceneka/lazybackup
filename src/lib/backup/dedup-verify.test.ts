import { describe, expect, test } from 'bun:test';
import { buildExpectedManifestMap } from './dedup-verify';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const dedupSnapshot = JSON.stringify({ enableDedup: true });

function row(overrides: Record<string, unknown> = {}) {
  return {
    artifactPath: '/backups/data/data.sql.gz.chunks.json',
    artifactSha256: SHA_A,
    configSnapshot: dedupSnapshot,
    status: 'success',
    artifactRemoved: false,
    ...overrides,
  };
}

describe('buildExpectedManifestMap', () => {
  test('maps local manifests relative to the destination base', () => {
    const result = buildExpectedManifestMap('local', '/backups/data', {
      rows: [
        row(),
        row({
          artifactPath: '/backups/data/2026-12-20_03-00-00/data.sql.gz.chunks.json',
          artifactSha256: SHA_B,
        }),
      ],
    });
    expect(result.dedupRows).toBe(2);
    expect(result.ignoredRows).toBe(0);
    expect([...result.expected.entries()]).toEqual([
      ['data.sql.gz.chunks.json', SHA_A],
      ['2026-12-20_03-00-00/data.sql.gz.chunks.json', SHA_B],
    ]);
  });

  test('maps server manifests and ignores artifacts outside the base', () => {
    const result = buildExpectedManifestMap('server', '/srv/backups/', {
      rows: [
        row({ artifactPath: '/srv/backups/data.sql.gz.chunks.json' }),
        row({
          artifactPath: '/srv/backups/2026-12-20_03-00-00/data.sql.gz.chunks.json',
          artifactSha256: SHA_B,
        }),
        row({ artifactPath: '/other/data.sql.gz.chunks.json' }),
      ],
    });
    expect(result.dedupRows).toBe(3);
    expect(result.ignoredRows).toBe(1);
    expect(result.expected.get('data.sql.gz.chunks.json')).toBe(SHA_A);
    expect(
      result.expected.get('2026-12-20_03-00-00/data.sql.gz.chunks.json')
    ).toBe(SHA_B);
    expect(result.expected.has('/other/data.sql.gz.chunks.json')).toBe(false);
  });

  test('maps s3 manifests for the matching bucket and prefix only', () => {
    const result = buildExpectedManifestMap('s3', 'team/backups', {
      bucket: 'my-bucket',
      rows: [
        row({ artifactPath: 's3://my-bucket/team/backups/db.sql.gz.chunks.json' }),
        row({
          artifactPath:
            's3://my-bucket/team/backups/2026-12-20_03-00-00/db.sql.gz.chunks.json',
          artifactSha256: SHA_B,
        }),
        row({ artifactPath: 's3://other-bucket/team/backups/db.sql.gz.chunks.json' }),
        row({ artifactPath: 's3://my-bucket/elsewhere/db.sql.gz.chunks.json' }),
      ],
    });
    expect(result.dedupRows).toBe(4);
    expect(result.ignoredRows).toBe(2);
    expect(result.expected.get('db.sql.gz.chunks.json')).toBe(SHA_A);
    expect(
      result.expected.get('2026-12-20_03-00-00/db.sql.gz.chunks.json')
    ).toBe(SHA_B);
  });

  test('maps peer manifests for the matching peer and destination prefix only', () => {
    const result = buildExpectedManifestMap('peer', 'backups/data', {
      peerId: 'peer-a',
      rows: [
        row({ artifactPath: 'peer://peer-a/backups/data/db.sql.gz.chunks.json' }),
        row({
          artifactPath: 'peer://peer-a/backups/data/v2/db.sql.gz.chunks.json',
          artifactSha256: SHA_B,
        }),
        row({ artifactPath: 'peer://peer-b/backups/data/db.sql.gz.chunks.json' }),
        row({ artifactPath: 'peer://peer-a/other/db.sql.gz.chunks.json' }),
      ],
    });
    expect(result.dedupRows).toBe(4);
    expect(result.ignoredRows).toBe(2);
    expect(result.expected.get('db.sql.gz.chunks.json')).toBe(SHA_A);
    expect(result.expected.get('v2/db.sql.gz.chunks.json')).toBe(SHA_B);
  });

  test('skips failed, removed, non-dedup and non-manifest history rows', () => {
    const result = buildExpectedManifestMap('local', '/backups/data', {
      rows: [
        row(),
        row({ status: 'failed' }),
        row({ artifactRemoved: true }),
        row({ configSnapshot: JSON.stringify({ enableDedup: false }) }),
        row({ configSnapshot: null }),
        row({ artifactPath: '/backups/data/data.sql.gz.age' }),
        row({ artifactSha256: null }),
      ],
    });
    expect(result.dedupRows).toBe(2);
    expect(result.ignoredRows).toBe(1);
    expect([...result.expected.keys()]).toEqual(['data.sql.gz.chunks.json']);
  });

  test('normalizes hashes and rejects unsafe relative paths', () => {
    const result = buildExpectedManifestMap('local', '/backups/data', {
      rows: [
        row({ artifactSha256: SHA_A.toUpperCase() }),
        row({ artifactPath: '/backups/data/../evil.chunks.json' }),
        row({
          artifactPath: '/backups/data/..hidden.chunks.json',
          artifactSha256: SHA_B,
        }),
      ],
    });
    expect(result.expected.get('data.sql.gz.chunks.json')).toBe(SHA_A);
    // A legitimate name starting with dots is kept, not mistaken for `..`.
    expect(result.expected.get('..hidden.chunks.json')).toBe(SHA_B);
    expect(result.ignoredRows).toBe(1);
  });
});

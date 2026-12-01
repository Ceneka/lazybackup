import { describe, expect, test } from 'bun:test';
import { filterRecoveryCandidates } from './candidates';

describe('filterRecoveryCandidates', () => {
  test('keeps only instance meta-backup archives, newest first', () => {
    const result = filterRecoveryCandidates([
      { key: 'lazybackup-instance-2026-01-01.tar.gz.age', size: 10, mtime: Date.parse('2026-01-01T00:00:00Z') },
      { key: 'peer-a/lazybackup-instance-2026-03-01_10-00-00.tar.gz.age', size: 30, mtime: Date.parse('2026-03-01T10:00:00Z') },
      { key: 'volume-data-2026-04-01.tar.gz.age', size: 5, mtime: Date.parse('2026-04-01T00:00:00Z') },
      { key: 'lazybackup-instance-2026-02-01.tar.gz', size: 20, mtime: Date.parse('2026-02-01T00:00:00Z') },
      { key: 'x/lazybackup-instance-2026-02-15.tar.gz.age', size: 25, mtime: Date.parse('2026-02-15T00:00:00Z') },
    ]);
    expect(result.map((c) => c.objectKey)).toEqual([
      'peer-a/lazybackup-instance-2026-03-01_10-00-00.tar.gz.age',
      'x/lazybackup-instance-2026-02-15.tar.gz.age',
      'lazybackup-instance-2026-01-01.tar.gz.age',
    ]);
    expect(result[0]!.sizeBytes).toBe(30);
    expect(result[0]!.modifiedAt).toBe('2026-03-01T10:00:00.000Z');
  });

  test('does not match a name that merely contains the pattern', () => {
    expect(
      filterRecoveryCandidates([{ key: 'notlazybackup-instance-1.tar.gz.age', size: 1, mtime: 0 }])
    ).toEqual([]);
  });
});

import { describe, expect, test } from 'bun:test';
import { stableArchiveRootName } from '@/lib/backup/index';

describe('stableArchiveRootName', () => {
  test('uses the source basename, ignoring trailing slashes', () => {
    expect(stableArchiveRootName('/root/mcdt/site-files', 'fb')).toBe('site-files');
    expect(stableArchiveRootName('/root/mcdt/site-files///', 'fb')).toBe('site-files');
    expect(stableArchiveRootName('bucket-prefix/photos/', 'fb')).toBe('photos');
  });

  test('falls back for roots and dot segments, never a random temp name', () => {
    expect(stableArchiveRootName('/', 'my-backup')).toBe('my-backup');
    expect(stableArchiveRootName('', 'my-backup')).toBe('my-backup');
    expect(stableArchiveRootName('/srv/..', 'my-backup')).toBe('my-backup');
    expect(stableArchiveRootName('.', 'my-backup')).toBe('my-backup');
  });
});

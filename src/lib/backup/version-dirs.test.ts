import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  compareVersionDirNames,
  createUniqueLocalVersionDir,
  cleanupLocalVersionDirs,
  formatVersionDirName,
  formatVersionTimestamp,
  parseVersionDirName,
  selectVersionDirNamesToDelete,
} from './version-dirs';

describe('version dir names', () => {
  test('parses plain and suffixed timestamp folders', () => {
    expect(parseVersionDirName('2026-08-07_23-15-01')).toEqual({
      base: '2026-08-07_23-15-01',
      ordinal: 1,
    });
    expect(parseVersionDirName('2026-08-07_23-15-01-2')).toEqual({
      base: '2026-08-07_23-15-01',
      ordinal: 2,
    });
    expect(parseVersionDirName('backup')).toBeNull();
    expect(parseVersionDirName('2026-08-07')).toBeNull();
  });

  test('formats suffixed names only after a collision', () => {
    expect(formatVersionDirName('2026-08-07_23-15-01')).toBe('2026-08-07_23-15-01');
    expect(formatVersionDirName('2026-08-07_23-15-01', 2)).toBe(
      '2026-08-07_23-15-01-2'
    );
  });

  test('names a 23:30 run on the local date (negative offset)', () => {
    // 2026-12-13T02:30Z is 23:30 on Dec 12 in Buenos Aires (UTC-3, no DST).
    const instant = new Date('2026-12-13T02:30:00Z');
    expect(
      formatVersionTimestamp(instant, 'America/Argentina/Buenos_Aires')
    ).toBe('2026-12-12_23-30-00');
    // The same instant named in the process/UTC timezone would be Dec 13.
    expect(formatVersionTimestamp(instant, 'UTC')).toBe('2026-12-13_02-30-00');
  });

  test('names a 00:30 run on the local date (positive offset)', () => {
    // 2026-12-12T11:30Z is 00:30 on Dec 13 in Auckland (UTC+13 in December).
    expect(formatVersionTimestamp(new Date('2026-12-12T11:30:00Z'), 'Pacific/Auckland')).toBe(
      '2026-12-13_00-30-00'
    );
  });

  test('a DST fall-back second collision gets a sortable suffix', () => {
    // Europe/Madrid 2026-10-25: 02:30 happens twice (CEST, then CET).
    const first = new Date('2026-10-25T00:30:00Z');
    const second = new Date('2026-10-25T01:30:00Z');
    const firstName = formatVersionTimestamp(first, 'Europe/Madrid');
    const secondName = formatVersionTimestamp(second, 'Europe/Madrid');
    expect(firstName).toBe('2026-10-25_02-30-00');
    expect(secondName).toBe(firstName);

    // The second run in that wall-clock second must take the -2 suffix, and the
    // suffix still sorts after the plain name (newest wins).
    const collision = formatVersionDirName(secondName, 2);
    expect(collision).toBe('2026-10-25_02-30-00-2');
    expect(compareVersionDirNames(firstName, collision)).toBeLessThan(0);
  });

  test('an invalid timezone falls back to the process timezone', () => {
    const local = new Date(2026, 7, 7, 23, 15, 1);
    expect(formatVersionTimestamp(local, 'Not/AZone')).toBe('2026-08-07_23-15-01');
    expect(formatVersionTimestamp(local, null)).toBe('2026-08-07_23-15-01');
  });

  test('sorts chronologically with numeric collision suffixes', () => {
    const names = [
      '2026-08-07_23-15-02-10',
      '2026-08-07_23-15-01',
      '2026-08-07_23-15-02-2',
      '2026-08-07_23-15-02',
    ];
    expect([...names].sort(compareVersionDirNames)).toEqual([
      '2026-08-07_23-15-01',
      '2026-08-07_23-15-02',
      '2026-08-07_23-15-02-2',
      '2026-08-07_23-15-02-10',
    ]);
  });

  test('keeps the newest folders, including suffixed ones', () => {
    const names = [
      '2026-08-07_23-15-01',
      '2026-08-07_23-15-01-2',
      '2026-08-07_23-15-01-10',
      '2026-08-07_23-15-02',
      'not-a-version',
    ];
    expect(selectVersionDirNamesToDelete(names, 2)).toEqual([
      '2026-08-07_23-15-01-2',
      '2026-08-07_23-15-01',
    ]);
  });

  test('never deletes the protected (just written) folder', () => {
    const names = [
      // A future-dated copy from a host with a fast clock.
      '2030-01-01_00-00-00',
      // The run that just finished after the clock was corrected.
      '2026-08-07_23-15-03',
    ];
    expect(selectVersionDirNamesToDelete(names, 1)).toEqual([
      '2026-08-07_23-15-03',
    ]);
    expect(
      selectVersionDirNamesToDelete(names, 1, ['2026-08-07_23-15-03'])
    ).toEqual([]);
  });

  test('protecting the normal newest folder does not keep an extra version', () => {
    const names = [
      '2026-08-07_23-15-01',
      '2026-08-07_23-15-02',
      '2026-08-07_23-15-03',
      '2026-08-07_23-15-04',
    ];
    expect(
      selectVersionDirNamesToDelete(names, 2, ['2026-08-07_23-15-04'])
    ).toEqual(['2026-08-07_23-15-02', '2026-08-07_23-15-01']);
  });
});

describe('local version folders', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-versions-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('never reuses an existing second: appends -2, -3 …', async () => {
    const first = await createUniqueLocalVersionDir(root, '2026-08-07_23-15-01');
    const second = await createUniqueLocalVersionDir(root, '2026-08-07_23-15-01');
    const third = await createUniqueLocalVersionDir(root, '2026-08-07_23-15-01');

    expect(path.basename(first)).toBe('2026-08-07_23-15-01');
    expect(path.basename(second)).toBe('2026-08-07_23-15-01-2');
    expect(path.basename(third)).toBe('2026-08-07_23-15-01-3');
    for (const dir of [first, second, third]) {
      expect((await fs.stat(dir)).isDirectory()).toBe(true);
    }
  });

  test('retention deletes oldest suffixed folders and returns their paths', async () => {
    const created: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      created.push(await createUniqueLocalVersionDir(root, '2026-08-07_23-15-01'));
    }
    await fs.writeFile(path.join(created[0]!, 'file.txt'), 'old');

    const deleted = await cleanupLocalVersionDirs(root, 2);

    expect(deleted.sort()).toEqual([created[0]!, created[1]!].sort());
    const remaining = (await fs.readdir(root)).sort();
    expect(remaining).toEqual(
      [path.basename(created[2]!), path.basename(created[3]!)].sort()
    );
  });

  test('a future-dated folder cannot make retention delete this run', async () => {
    // Simulate a copy created while the clock was ahead.
    const future = await createUniqueLocalVersionDir(root, '2030-01-01_00-00-00');
    await fs.writeFile(path.join(future, 'old.txt'), 'older backup');

    const current = await createUniqueLocalVersionDir(root, '2026-08-07_23-15-01');
    await fs.writeFile(path.join(current, 'new.txt'), 'fresh backup');

    const deleted = await cleanupLocalVersionDirs(root, 1, {
      protectedNames: [path.basename(current)],
    });

    expect(deleted).toEqual([]);
    expect(await fs.readFile(path.join(current, 'new.txt'), 'utf8')).toBe('fresh backup');
    expect(await fs.readFile(path.join(future, 'old.txt'), 'utf8')).toBe('older backup');
  });
});

describe('pickPreviousVersionName / findLocalLinkDest', () => {
  test('picks the newest older version, ignoring other names', async () => {
    const { pickPreviousVersionName } = await import('./version-dirs');
    const names = [
      '2026-08-05_10-00-00',
      '2026-08-07_10-00-00',
      '2026-08-07_10-00-00-2',
      'notes',
      '2026-08-09_10-00-00',
    ];
    expect(pickPreviousVersionName(names, '2026-08-08_10-00-00')).toBe('2026-08-07_10-00-00-2');
    expect(pickPreviousVersionName(names, '2026-08-07_10-00-00-2')).toBe('2026-08-07_10-00-00');
    expect(pickPreviousVersionName(names, '2026-08-05_10-00-00')).toBeNull();
    expect(pickPreviousVersionName(names, 'notes')).toBeNull();
  });

  test('findLocalLinkDest returns a sibling path or null', async () => {
    const { findLocalLinkDest } = await import('./version-dirs');
    const fsp = await import('fs/promises');
    const osm = await import('os');
    const pathm = await import('path');
    const root = await fsp.mkdtemp(pathm.join(osm.tmpdir(), 'lb-linkdest-'));
    try {
      const current = pathm.join(root, '2026-08-08_10-00-00');
      await fsp.mkdir(current);
      expect(await findLocalLinkDest(current)).toBeNull();
      await fsp.mkdir(pathm.join(root, '2026-08-07_10-00-00'));
      expect(await findLocalLinkDest(current)).toBe('../2026-08-07_10-00-00');
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

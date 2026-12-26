import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'fs/promises';
import path from 'path';
import { getFolder, listVersions } from './catalog';
import { makeRig, tempDir, type Rig } from './harness';

setDefaultTimeout(30_000);

const rigs: Rig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) {
    const dir = dirs.pop()!;
    await fs.chmod(path.join(dir, 'sub'), 0o700).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function setup(keep = 2) {
  let tick = Date.parse('2026-01-01T03:00:00Z');
  const rig = await makeRig({ partBytes: 64 * 1024, now: () => new Date((tick += 60_000)) });
  rigs.push(rig);
  await rig.service.state();
  await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
  const src = await tempDir('lazybro-src-');
  dirs.push(src);
  await fs.mkdir(path.join(src, 'sub'));
  await fs.writeFile(path.join(src, 'sub', 'photo.jpg'), 'irreplaceable');
  const folder = await rig.service.addFolder({ path: src, keep });
  const run = async (options: { acceptEmpty?: boolean } = {}) => {
    const { job } = rig.service.startBackup(folder.id, options);
    await rig.service.drain();
    return rig.service.getJob(job.jobId)!;
  };
  const complete = () =>
    listVersions(rig.db, folder.id).filter((row) => row.status === 'complete').map((row) => row.id);
  const empty = async () => {
    await fs.rm(path.join(src, 'sub'), { recursive: true });
  };
  return { rig, src, folder, run, complete, empty };
}

const isRoot = process.getuid?.() === 0;

describe('a source that suddenly has nothing to read', () => {
  test('an empty folder fails the run and every stored version stays', async () => {
    const s = await setup();
    expect((await s.run()).state).toBe('done');
    expect((await s.run()).state).toBe('done');
    const before = s.complete();
    const objects = [...s.rig.host.objects.keys()].sort();
    await s.empty();
    for (let night = 0; night < 4; night += 1) {
      const job = await s.run();
      expect(job.state).toBe('failed');
      expect(job.code).toBe('source_empty');
    }
    expect(s.complete()).toEqual(before);
    expect([...s.rig.host.objects.keys()].sort()).toEqual(objects);
    const row = getFolder(s.rig.db, s.folder.id)!;
    expect(row.last_error_code).toBe('source_empty');
    expect(row.last_error).toContain('no files now');
  });

  test('folders without a single file count as empty', async () => {
    const s = await setup();
    await s.run();
    await fs.rm(path.join(s.src, 'sub', 'photo.jpg'));
    expect((await s.run()).code).toBe('source_empty');
    expect(s.complete()).toHaveLength(1);
  });

  test('a full host does not lose a version to an empty run', async () => {
    const s = await setup();
    await s.run();
    await s.run();
    const before = s.complete();
    await s.empty();
    s.rig.host.quota.value = 1;
    expect((await s.run()).code).toBe('source_empty');
    expect(s.complete()).toEqual(before);
  });

  test('a missing folder fails the run and every stored version stays', async () => {
    const s = await setup();
    await s.run();
    const before = s.complete();
    await fs.rm(s.src, { recursive: true });
    expect((await s.run()).state).toBe('failed');
    expect(s.complete()).toEqual(before);
  });

  test('accepting the empty folder stores it, and later runs need no new consent', async () => {
    const s = await setup();
    await s.run();
    await s.empty();
    expect((await s.run()).code).toBe('source_empty');
    expect((await s.run({ acceptEmpty: true })).state).toBe('done');
    expect(getFolder(s.rig.db, s.folder.id)!.last_error_code).toBeNull();
    expect((await s.run()).state).toBe('done');
    // Files came back and went away again: that is a new surprise.
    await fs.writeFile(path.join(s.src, 'back.txt'), 'x');
    expect((await s.run()).state).toBe('done');
    await fs.rm(path.join(s.src, 'back.txt'));
    expect((await s.run()).code).toBe('source_empty');
  });

  test('a folder that never had files backs up normally', async () => {
    const s = await setup();
    await s.empty();
    expect((await s.run()).state).toBe('done');
    expect((await s.run()).state).toBe('done');
  });

  test('versions of an older LazyBro: an empty one it stored is not taken as consent', async () => {
    const s = await setup(3);
    await s.run();
    await s.empty();
    await s.run({ acceptEmpty: true });
    s.rig.db.query('UPDATE own_versions SET file_count = NULL, unreadable_count = NULL').run();
    expect((await s.run()).code).toBe('source_empty');
    expect(s.complete()).toHaveLength(2);
  });
});

describe('a source that is partly unreadable', () => {
  test.skipIf(isRoot || process.platform === 'win32')(
    'nothing readable at all fails; a consent to "empty" does not cover it',
    async () => {
      const s = await setup();
      await s.run();
      const before = s.complete();
      await fs.chmod(path.join(s.src, 'sub'), 0o000);
      expect((await s.run()).code).toBe('source_unreadable');
      expect((await s.run({ acceptEmpty: true })).code).toBe('source_unreadable');
      expect(s.complete()).toEqual(before);
    }
  );

  test.skipIf(isRoot || process.platform === 'win32')(
    'the newest full version outlives runs that miss a folder, then goes normally',
    async () => {
      const s = await setup();
      await fs.writeFile(path.join(s.src, 'readable.txt'), 'yes');
      await s.run();
      await s.run();
      const full = s.complete()[0]!;
      await fs.chmod(path.join(s.src, 'sub'), 0o000);
      for (let night = 0; night < 4; night += 1) expect((await s.run()).state).toBe('done');
      // Two kept versions plus the full one; no unbounded growth.
      expect(s.complete()).toHaveLength(3);
      expect(s.complete()).toContain(full);
      expect(getFolder(s.rig.db, s.folder.id)!.last_warning).toContain('1 file or folder');
      await fs.chmod(path.join(s.src, 'sub'), 0o700);
      await s.run();
      await s.run();
      expect(s.complete()).toHaveLength(2);
      expect(s.complete()).not.toContain(full);
      expect(getFolder(s.rig.db, s.folder.id)!.last_warning).toBeNull();
    }
  );
});

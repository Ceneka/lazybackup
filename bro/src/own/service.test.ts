import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import { makeRig, makeSourceTree, tempDir, type Rig } from './harness';
import { JobQueue } from './jobs';
import { nextDueAt, parseSchedule } from './schedule';
import { OwnError } from './errors';

const rigs: Rig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function confirmedRig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = await makeRig({ partBytes: 64 * 1024, ...options });
  rigs.push(rig);
  await rig.service.state();
  await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
  return rig;
}

async function sourceDir(): Promise<string> {
  const dir = await tempDir('lazybro-svc-src-');
  dirs.push(dir);
  await makeSourceTree(dir);
  return dir;
}

describe('schedule', () => {
  test('daily HH:MM is the next strictly later local occurrence', () => {
    const schedule = parseSchedule({ kind: 'daily', time: '03:00' });
    const morning = new Date(2026, 0, 5, 1, 0, 0);
    expect(nextDueAt(schedule, morning).getTime()).toBe(new Date(2026, 0, 5, 3, 0, 0).getTime());
    const afterRun = new Date(2026, 0, 5, 3, 0, 0);
    expect(nextDueAt(schedule, afterRun).getTime()).toBe(new Date(2026, 0, 6, 3, 0, 0).getTime());
    const evening = new Date(2026, 0, 5, 23, 30, 0);
    expect(nextDueAt(schedule, evening).getTime()).toBe(new Date(2026, 0, 6, 3, 0, 0).getTime());
  });

  test('daily keeps the wall-clock time across the March DST change', () => {
    const schedule = parseSchedule({ kind: 'daily', time: '03:30' });
    const before = new Date(2026, 2, 7, 12, 0, 0);
    const next = nextDueAt(schedule, before);
    expect(next.getDate()).toBe(8);
    expect(next.getHours()).toBe(3);
    expect(next.getMinutes()).toBe(30);
  });

  test('every N hours counts from the moment it is computed', () => {
    const schedule = parseSchedule({ kind: 'every', hours: 6 });
    const from = new Date(2026, 4, 1, 10, 15);
    expect(nextDueAt(schedule, from).getTime()).toBe(from.getTime() + 6 * 3_600_000);
  });

  test('rejects malformed times and hour counts', () => {
    expect(() => parseSchedule({ kind: 'daily', time: '3:00' })).toThrow(OwnError);
    expect(() => parseSchedule({ kind: 'daily', time: '24:00' })).toThrow(OwnError);
    expect(() => parseSchedule({ kind: 'every', hours: 0 })).toThrow(OwnError);
    expect(() => parseSchedule({ kind: 'every', hours: 169 })).toThrow(OwnError);
    expect(() => parseSchedule({ kind: 'weekly' })).toThrow(OwnError);
  });
});

describe('startup recovery', () => {
  test('a version left running by a crash is marked failed on startup', async () => {
    const rig = await confirmedRig();
    const { insertFolder, insertVersion, listVersions } = await import('./catalog');
    insertFolder(rig.db, {
      id: 'FolderIdForTests',
      label: 'x',
      source_path: '/x/y',
      keep_versions: 3,
      schedule: { kind: 'daily', time: '03:00' },
      enabled: 1,
      next_due_at: null,
      last_run_at: null,
      last_error: null,
      created_at: new Date(2026, 0, 1).toISOString(),
    });
    insertVersion(rig.db, {
      id: '20260101T000000Z-aaaa',
      folder_id: 'FolderIdForTests',
      status: 'running',
      started_at: new Date(2026, 0, 1).toISOString(),
      finished_at: null,
      plain_bytes: null,
      cipher_bytes: null,
      part_count: 0,
      tar_sha256: null,
      error: null,
    });
    await rig.service.start();
    rig.service.stop();
    const [row] = listVersions(rig.db, 'FolderIdForTests');
    expect(row!.status).toBe('failed');
    expect(row!.error).toContain('Interrupted');
  });
});

describe('scheduler', () => {
  test('a due folder is enqueued once and its next run moves forward', async () => {
    const rig = await confirmedRig({ now: () => new Date(2026, 0, 5, 3, 0, 5) });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, schedule: { kind: 'daily', time: '03:00' } });
    // Make it due now.
    const { updateFolder } = await import('./catalog');
    updateFolder(rig.db, folder.id, { next_due_at: new Date(2026, 0, 5, 3, 0, 0).toISOString() });

    rig.service.tick();
    rig.service.tick();
    await rig.service.drain();
    const jobs = (await rig.service.state()).jobs.filter((j) => j.kind === 'backup');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.state).toBe('done');

    const after = (await rig.service.state()).folders[0]!;
    expect(after.nextDueAt).toBe(new Date(2026, 0, 6, 3, 0, 0).toISOString());
  });

  test('nothing is scheduled while the friend is not connected', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    const { updateFolder } = await import('./catalog');
    updateFolder(rig.db, folder.id, { next_due_at: new Date(2000, 0, 1).toISOString() });
    rig.cfg.outboundToken = null;
    rig.service.tick();
    expect((await rig.service.state()).jobs).toHaveLength(0);
    expect((await rig.service.state()).folders[0]!.nextDueAt).toBe(new Date(2000, 0, 1).toISOString());
  });

  test('a due folder waits for key confirmation instead of being skipped', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    const { updateFolder } = await import('./catalog');
    updateFolder(rig.db, folder.id, { next_due_at: new Date(2000, 0, 1).toISOString() });
    rig.cfg.keyBackupConfirmedAt = null;
    rig.service.tick();
    expect((await rig.service.state()).jobs).toHaveLength(0);
    expect((await rig.service.state()).folders[0]!.nextDueAt).toBe(new Date(2000, 0, 1).toISOString());
  });
});

describe('host responses', () => {
  test('a 401 from the host stops the job with "Not connected" and stops the scheduler', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.host.revoked.value = true;
    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.code).toBe('not_connected');
    expect(done.error).toContain('Not connected');
    expect(rig.service.connected()).toBe(false);
    expect(() => rig.service.startBackup(folder.id)).toThrow(/Not connected|Connect to/);
  });

  test('a 403 on upload surfaces "Your friend paused backups"', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.host.paused.value = true;
    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.code).toBe('paused');
    expect(done.error).toBe('Your friend paused backups. Try again later.');
    // The folder keeps its place: the failure is recorded, nothing is orphaned.
    expect((await rig.service.state()).folders[0]!.lastError).toContain('paused');
  });

  test('a quota refusal from the host is shown as the host said it', async () => {
    const rig = await confirmedRig({ quotaBytes: 1000 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.error).toMatch(/quota exceeded/i);
  });

  test('an unreachable host does not blank the versions list: the local list still shows, without retrying for minutes', async () => {
    // Default backoff in production is about a minute; a Versions screen must not wait for it.
    const rig = await confirmedRig({ retryDelaysMs: [30_000, 30_000] });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    rig.host.offline.value = true;
    const started = Date.now();
    const versions = await rig.service.listFolderVersions(folder.id, { refresh: true });
    expect(versions).toHaveLength(1);
    expect(versions[0]!.status).toBe('complete');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('folders and versions', () => {
  test('a second backup of the same folder while one is queued returns the same job', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    const first = rig.service.startBackup(folder.id);
    const second = rig.service.startBackup(folder.id);
    expect(second.job.jobId).toBe(first.job.jobId);
    expect(second.created).toBe(false);
    await rig.service.drain();
  });

  test('a folder cannot be added twice, and bad input is refused', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    await rig.service.addFolder({ path: src });
    await expect(rig.service.addFolder({ path: src })).rejects.toMatchObject({ code: 'conflict' });
    await expect(rig.service.addFolder({ path: 'relative' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(rig.service.addFolder({ path: '/' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(rig.service.addFolder({ path: '/definitely/not/here/xyz' })).rejects.toMatchObject({ code: 'invalid' });
  });

  test('keep is bounded and the label defaults to the folder name', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    await expect(rig.service.addFolder({ path: src, keep: 0 })).rejects.toMatchObject({ code: 'invalid' });
    const folder = await rig.service.addFolder({ path: src, keep: 5 });
    expect(folder.keep).toBe(5);
    expect(folder.label.length).toBeGreaterThan(0);
    const renamed = rig.service.updateFolder(folder.id, { label: 'Renamed', enabled: false });
    expect(renamed.label).toBe('Renamed');
    expect(renamed.enabled).toBe(false);
  });

  test('deleting a folder with remote data removes its objects; keeping remote data leaves them', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    expect(rig.host.objects.size).toBeGreaterThan(0);

    // Without an explicit choice the copies would be orphaned, so the delete is refused.
    await expect(rig.service.deleteFolder(folder.id, { deleteRemote: false })).rejects.toMatchObject({
      code: 'remote_copies_remain',
    });
    await rig.service.deleteFolder(folder.id, { deleteRemote: false, keepRemote: true });
    expect(rig.host.objects.size).toBeGreaterThan(0);
    expect(rig.cfg.ownKeptFolders?.map((kept) => kept.id)).toEqual([folder.id]);

    const again = await rig.service.addFolder({ path: src });
    rig.service.startBackup(again.id);
    await rig.service.drain();
    await rig.service.deleteFolder(again.id, { deleteRemote: true });
    const leftover = [...rig.host.objects.keys()].filter((key) => key.includes(`/f/${again.id}/`));
    expect(leftover).toHaveLength(0);
  });

  test('a version cannot be restored into the same version twice at once', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;
    const dir = await tempDir('lazybro-two-');
    dirs.push(dir);
    await rig.service.startRestore(versionId, `${dir}/a`);
    await expect(rig.service.startRestore(versionId, `${dir}/b`)).rejects.toMatchObject({ code: 'busy' });
    await rig.service.drain();
  });

  test('disconnect with deleteMyBackups removes everything under v1/ on the host', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    expect(rig.host.objects.size).toBeGreaterThan(0);
    const removed = await rig.service.deleteAllRemote();
    expect(removed).toBeGreaterThan(0);
    expect(rig.host.objects.size).toBe(0);
    rig.service.clearCatalog();
    expect(await rig.service.listFolderVersions(folder.id, { refresh: false })).toHaveLength(0);
  });

  test('summary reports folders, key confirmation and the running job', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    await rig.service.addFolder({ path: src });
    const summary = rig.service.summary();
    expect(summary.folders).toBe(1);
    expect(summary.keyConfirmed).toBe(true);
    expect(summary.runningJob).toBeNull();
  });
});

describe('job queue', () => {
  test('jobs run one at a time, in order, and record progress and warnings', async () => {
    const order: string[] = [];
    const queue = new JobQueue();
    const first = queue.enqueue({
      kind: 'backup',
      folderId: 'f1',
      run: async (ctx) => {
        order.push('first-start');
        ctx.progress({ phase: 'Packing', bytesDone: 10, bytesTotal: 100 });
        ctx.warn('Skipped one');
        await new Promise((r) => setTimeout(r, 5));
        order.push('first-end');
      },
    });
    const second = queue.enqueue({
      kind: 'restore',
      folderId: 'f1',
      run: async () => {
        order.push('second');
        throw new OwnError('damaged', 'broken');
      },
    });
    await queue.drain();
    expect(order).toEqual(['first-start', 'first-end', 'second']);
    expect(queue.get(first.jobId)!.state).toBe('done');
    expect(queue.get(first.jobId)!.warnings).toEqual(['Skipped one']);
    const failed = queue.get(second.jobId)!;
    expect(failed.state).toBe('failed');
    expect(failed.code).toBe('damaged');
    expect(failed.error).toBe('broken');
  });

  test('a folder with a queued backup is reported as busy for that folder only', async () => {
    const queue = new JobQueue();
    const gate = { open: () => {} };
    const blocker = new Promise<void>((resolve) => (gate.open = resolve));
    queue.enqueue({ kind: 'backup', folderId: 'a', run: () => blocker });
    queue.enqueue({ kind: 'backup', folderId: 'b', run: async () => {} });
    expect(queue.busyWith('a', null)).toBe(true);
    expect(queue.busyWith('c', null)).toBe(false);
    gate.open();
    await queue.drain();
    expect(queue.busyWith('a', null)).toBe(false);
  });
});

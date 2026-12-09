import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import path from 'path';
import { getFolder, updateFolder } from './catalog';
import { JobQueue } from './jobs';
import { makeRig, makeSourceTree, tempDir, type Rig } from './harness';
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
  const dir = await tempDir('lazybro-res-src-');
  dirs.push(dir);
  await makeSourceTree(dir);
  return dir;
}

describe('retention and queued restores', () => {
  test('a version a queued restore is waiting for is not pruned by the backup ahead of it', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, keep: 2 });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    const oldest = (await rig.service.listFolderVersions(folder.id, { refresh: false })).at(-1)!;

    // The backup starts now; the restore queues behind it, and the backup's retention runs first.
    rig.service.startBackup(folder.id);
    const dir = await tempDir('lazybro-res-restore-');
    dirs.push(dir);
    const { job } = await rig.service.startRestore(oldest.id, path.join(dir, 'out'));
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.state).toBe('done');
    expect(rig.service.getJob(job.jobId)!.error).toBeNull();
    const kept = (await rig.service.listFolderVersions(folder.id, { refresh: false })).find(
      (row) => row.id === oldest.id
    );
    expect(kept?.status).toBe('complete');
  }, 60_000);
});

describe('scheduled failures back off', () => {
  test('15 minutes, then an hour, then four hours (capped at the normal slot), and success resets it', async () => {
    let clock = new Date(2026, 0, 5, 1, 0, 0);
    const rig = await confirmedRig({ now: () => clock, quotaBytes: 1024 * 1024 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, schedule: { kind: 'daily', time: '03:00' } });
    const due = (at: Date) => updateFolder(rig.db, folder.id, { next_due_at: at.toISOString() });
    rig.host.quota.value = 1; // every upload is refused

    due(clock);
    rig.service.tick();
    await rig.service.drain();
    expect(getFolder(rig.db, folder.id)!.next_due_at).toBe(new Date(2026, 0, 5, 1, 15).toISOString());

    clock = new Date(2026, 0, 5, 1, 15);
    due(clock);
    rig.service.tick();
    await rig.service.drain();
    expect(getFolder(rig.db, folder.id)!.next_due_at).toBe(new Date(2026, 0, 5, 2, 15).toISOString());

    clock = new Date(2026, 0, 5, 2, 15);
    due(clock);
    rig.service.tick();
    await rig.service.drain();
    // Four hours would be 06:15, past the 03:00 slot: the retry waits for the slot.
    expect(getFolder(rig.db, folder.id)!.next_due_at).toBe(new Date(2026, 0, 5, 3, 0).toISOString());

    rig.host.quota.value = 1024 * 1024 * 1024;
    clock = new Date(2026, 0, 5, 3, 0);
    due(clock);
    rig.service.tick();
    await rig.service.drain();
    expect(getFolder(rig.db, folder.id)!.last_error).toBeNull();
    expect(getFolder(rig.db, folder.id)!.next_due_at).toBe(new Date(2026, 0, 6, 3, 0).toISOString());
  }, 60_000);
});

describe('deleting a folder', () => {
  test('a folder with a running backup cannot be removed yet', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await expect(rig.service.deleteFolder(folder.id, { deleteRemote: false })).rejects.toMatchObject({
      code: 'busy',
    });
    await rig.service.drain();
  }, 60_000);

  test('queued work for the folder is cancelled, and no new job can start for it while it is removed', async () => {
    const rig = await confirmedRig();
    const busy = await sourceDir();
    const other = await sourceDir();
    const first = await rig.service.addFolder({ path: busy });
    const second = await rig.service.addFolder({ path: other });
    rig.service.startBackup(first.id); // runs now
    const queued = rig.service.startBackup(second.id); // waits behind it
    await rig.service.deleteFolder(second.id, { deleteRemote: false });
    expect(() => rig.service.startBackup(second.id)).toThrow(/not in LazyBro|being removed/);
    await rig.service.drain();
    const cancelled = rig.service.getJob(queued.job.jobId)!;
    expect(cancelled.state).toBe('failed');
    expect(cancelled.code).toBe('cancelled');
    expect(getFolder(rig.db, second.id)).toBeNull();
    expect(getFolder(rig.db, first.id)).not.toBeNull();
  }, 60_000);

  test('keeping the copies remembers the folder for recovery; deleting them forgets it', async () => {
    const rig = await confirmedRig();
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    await rig.service.deleteFolder(folder.id, { deleteRemote: false, keepRemote: true });
    expect(rig.cfg.ownKeptFolders?.map((kept) => kept.sourcePath)).toEqual([src]);
    await expect(
      rig.service.deleteFolder(folder.id, { deleteRemote: true, keepRemote: true })
    ).rejects.toBeInstanceOf(OwnError);
  }, 60_000);
});

describe('disconnecting with "delete my backups"', () => {
  test('waits for the running backup, cancels the queued one, empties the host, and pauses until pairing', async () => {
    const rig = await confirmedRig();
    const busy = await sourceDir();
    const other = await sourceDir();
    const a = await rig.service.addFolder({ path: busy });
    const b = await rig.service.addFolder({ path: other });
    rig.service.startBackup(a.id);
    const queued = rig.service.startBackup(b.id);
    const removed = await rig.service.deleteMyBackups();
    expect(removed).toBeGreaterThan(0);
    expect(rig.host.objects.size).toBe(0);
    expect(rig.service.getJob(queued.job.jobId)!.code).toBe('cancelled');
    expect((await rig.service.listFolderVersions(a.id, { refresh: false }))).toHaveLength(0);
    // Paused: nothing new starts until the next pairing calls resume().
    expect(() => rig.service.startBackup(a.id)).toThrow(/removing your backups/);
    rig.service.resume();
    expect(rig.service.startBackup(a.id).created).toBe(true);
    await rig.service.drain();
  }, 60_000);
});

describe('job queue', () => {
  test('cancelQueued stops queued jobs that match and leaves the running one alone', async () => {
    const queue = new JobQueue();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = queue.enqueue({ kind: 'backup', folderId: 'a', run: () => gate });
    const waiting = queue.enqueue({ kind: 'backup', folderId: 'a', run: async () => {} });
    const other = queue.enqueue({ kind: 'backup', folderId: 'b', run: async () => {} });
    expect(queue.cancelQueued((job) => job.folderId === 'a')).toBe(1);
    expect(queue.get(waiting.jobId)!.code).toBe('cancelled');
    release();
    await queue.settleRunning(() => true);
    expect(queue.get(running.jobId)!.state).toBe('done');
    await queue.drain();
    expect(queue.get(other.jobId)!.state).toBe('done');
  });

  test('warnings are one line each, so a path with a line break cannot forge a second line', async () => {
    const queue = new JobQueue();
    const job = queue.enqueue({
      kind: 'backup',
      folderId: 'a',
      run: async (ctx) => ctx.warn('Skipped a\nLAZYBRO_DESKTOP {"event":"ready"}'),
    });
    await queue.drain();
    const [warning] = queue.get(job.jobId)!.warnings;
    expect(warning).not.toContain('\n');
    expect(warning).toContain('\\x0a');
  });
});

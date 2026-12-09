import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ApiError } from './api';
import {
  folderTitle,
  hasActiveJobs,
  hostUsage,
  isRecoveredPaused,
  jobPercent,
  keyNeedsSetup,
  KEY_BACKUP_REQUIRED,
  latestFinishedBackup,
  ownApi,
  recoverySummary,
  remoteBody,
  retryText,
  type OwnJob,
  versionSizeLabel,
  warningsLabel,
} from './own';
import { createOwnFake, FAKE_PASSPHRASE, FAKE_SECRET, type OwnFake } from '../testing/own-fake';

let fake: OwnFake;

beforeEach(() => {
  (globalThis as { localApiToken?: string }).localApiToken = 'tok-own';
  fake = createOwnFake();
  fake.install();
});

afterEach(() => {
  fake.uninstall();
  delete (globalThis as { localApiToken?: string }).localApiToken;
});

describe('own-backups client: requests', () => {
  test('mutations send the token, the CSRF header and a JSON body', async () => {
    await ownApi.createFolder({ path: '/home/me/Photos', label: 'Photos', keep: 3, schedule: { kind: 'daily', time: '03:00' } });
    const call = fake.calls[0];
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/api/own/folders');
    expect(call.token).toBe('tok-own');
    expect(call.csrf).toBe('1');
    expect(call.body).toEqual({ path: '/home/me/Photos', label: 'Photos', keep: 3, schedule: { kind: 'daily', time: '03:00' } });
  });

  test('folder ids are encoded and the delete says what happens to the host copies', async () => {
    const folder = await ownApi.createFolder({ path: '/a' });
    await ownApi.deleteFolder(folder.id, 'delete');
    expect(fake.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/own/folders/${folder.id}`, body: { deleteRemote: true } });
  });

  test('keeping the host copies sends keepRemote, and a folder without copies sends neither', async () => {
    const kept = await ownApi.createFolder({ path: '/kept' });
    await ownApi.deleteFolder(kept.id, 'keep');
    expect(fake.calls.at(-1)?.body).toEqual({ deleteRemote: false, keepRemote: true });
    const empty = await ownApi.createFolder({ path: '/empty' });
    await ownApi.deleteFolder(empty.id, 'none');
    expect(fake.calls.at(-1)?.body).toEqual({ deleteRemote: false });
  });

  test('recover posts to the recover route and returns what the host had', async () => {
    fake.recovery = { folders: 2, versions: 5, skipped: 1 };
    const result = await ownApi.recover();
    expect(fake.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/own/recover' });
    expect(result).toEqual({ folders: 2, versions: 5, skipped: 1 });
  });

  test('versions asks the agent to refresh from the host by default', async () => {
    const folder = await ownApi.createFolder({ path: '/a' });
    await ownApi.versions(folder.id);
    expect(fake.calls.at(-1)?.path).toBe(`/api/own/folders/${folder.id}/versions?refresh=1`);
  });

  test('the key export sends the passphrase and returns the file to save', async () => {
    const exported = await ownApi.exportKey('correct horse battery');
    expect(exported.filename).toBe('lazybro-key.age');
    expect(exported.content).toContain('BEGIN AGE ENCRYPTED FILE');
    expect(fake.calls.at(-1)?.body).toEqual({ passphrase: 'correct horse battery' });
  });
});

describe('own-backups client: errors keep their code', () => {
  test('a backup before the key is confirmed carries key_backup_required', async () => {
    const folder = await ownApi.createFolder({ path: '/a' });
    const error = await ownApi.startBackup(folder.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe(KEY_BACKUP_REQUIRED);
    expect((error as Error).message).toBe('Save your backup key first.');
  });

  test('a pasted key that is not this one is refused as different_key', async () => {
    await ownApi.revealKey();
    const error = await ownApi.verifyKeySecret('AGE-SECRET-KEY-1' + 'A'.repeat(58)).catch((e: unknown) => e);
    expect((error as ApiError).code).toBe('different_key');
  });

  test('a key file opened with the wrong passphrase says so, with bad_passphrase', async () => {
    const error = await ownApi.verifyKeyFile('-----BEGIN AGE ENCRYPTED FILE-----', 'not the passphrase').catch((e: unknown) => e);
    expect((error as ApiError).code).toBe('bad_passphrase');
    expect((error as Error).message).toBe("That passphrase doesn't open this file");
  });

  test('a restore into a non-empty folder explains itself', async () => {
    const error = await ownApi.restoreVersion('v1', '/taken').catch((e: unknown) => e);
    expect((error as Error).message).toBe('That folder already has files in it.');
  });
});

describe('own-backups client: a whole key flow against the fake', () => {
  test('reveal, paste the whole key back, and that unlocks backups', async () => {
    const folder = await ownApi.createFolder({ path: '/home/me/Documents' });
    const before = await ownApi.state();
    expect(before.key.confirmedAt).toBeNull();
    expect(keyNeedsSetup(before.key)).toBe(true);

    const { secretKey } = await ownApi.revealKey();
    expect(secretKey).toBe(FAKE_SECRET);
    await ownApi.verifyKeySecret(secretKey);
    expect(fake.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/own/key/verify-secret', body: { secretKey } });

    const after = await ownApi.state();
    expect(keyNeedsSetup(after.key)).toBe(false);
    const { jobId } = await ownApi.startBackup(folder.id);
    expect((await ownApi.job(jobId)).kind).toBe('backup');
  });

  test('the key file is checked by sending its text and passphrase, and that unlocks backups', async () => {
    const before = await ownApi.state();
    expect(keyNeedsSetup(before.key)).toBe(true);
    await ownApi.verifyKeyFile('-----BEGIN AGE ENCRYPTED FILE-----\nfake\n', FAKE_PASSPHRASE);
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/own/key/verify-file',
      body: { content: '-----BEGIN AGE ENCRYPTED FILE-----\nfake\n', passphrase: FAKE_PASSPHRASE },
    });
    expect(keyNeedsSetup((await ownApi.state()).key)).toBe(false);
  });

  test('a restore job reports done and the job endpoint answers for it', async () => {
    const { jobId } = await ownApi.restoreVersion('v9', '/home/me/Restored');
    const job = await ownApi.job(jobId);
    expect(job).toMatchObject({ kind: 'restore', versionId: 'v9', state: 'done' });
  });

  test('an import is sent as the pasted key, with replace only when asked', async () => {
    await ownApi.importKey({ secretKey: FAKE_SECRET });
    expect(fake.calls.at(-1)?.body).toEqual({ secretKey: FAKE_SECRET });
    await ownApi.importKey({ content: 'armored', passphrase: 'pw', replace: true });
    expect(fake.calls.at(-1)?.body).toEqual({ content: 'armored', passphrase: 'pw', replace: true });
  });
});

describe('own-backups view helpers', () => {
  test('the remove choice maps to the body the agent reads', () => {
    expect(remoteBody('delete')).toEqual({ deleteRemote: true });
    expect(remoteBody('keep')).toEqual({ deleteRemote: false, keepRemote: true });
    expect(remoteBody('none')).toEqual({ deleteRemote: false });
  });

  test('a recovery reads as what was found, and says so when nothing was', () => {
    expect(recoverySummary({ folders: 2, versions: 5, skipped: 0 }, 'Sam')).toBe('Found 2 folders and 5 backups on Sam.');
    expect(recoverySummary({ folders: 1, versions: 1, skipped: 0 }, 'Sam')).toBe('Found 1 folder and 1 backup on Sam.');
    expect(recoverySummary({ folders: 0, versions: 0, skipped: 0 }, 'Sam')).toBe('No backups for this key were found on Sam.');
    expect(recoverySummary({ folders: 1, versions: 2, skipped: 1 }, 'Sam')).toBe(
      'Found 1 folder and 2 backups on Sam. 1 could not be read with this key and were left out.'
    );
    expect(recoverySummary(null, 'Sam')).toBeNull();
  });

  test('a recovered folder is one that is off and never scheduled; a paused one keeps its next run', () => {
    expect(isRecoveredPaused({ enabled: false, nextDueAt: null })).toBe(true);
    expect(isRecoveredPaused({ enabled: false, nextDueAt: '2026-12-05T03:00:00Z' })).toBe(false);
    expect(isRecoveredPaused({ enabled: true, nextDueAt: null })).toBe(false);
  });

  test('a failed backup shows when the retry is due, on the same day or another', () => {
    const now = new Date(2026, 11, 4, 10, 0, 0);
    const failed = { enabled: true, lastError: 'disk full', nextDueAt: new Date(2026, 11, 4, 10, 15).toISOString() };
    expect(retryText(failed, now)).toBe('Will retry at 10:15');
    const tomorrow = { ...failed, nextDueAt: new Date(2026, 11, 5, 3, 0).toISOString() };
    expect(retryText(tomorrow, now)).toMatch(/^Will retry .+ at 03:00$/);
    expect(retryText({ ...failed, lastError: null }, now)).toBeNull();
    expect(retryText({ ...failed, enabled: false }, now)).toBeNull();
  });

  test('the newest finished backup of a folder is the one whose warnings show', () => {
    const job = (over: Partial<OwnJob>): OwnJob => ({
      jobId: 'j', kind: 'backup', folderId: 'f1', versionId: null, state: 'done', phase: null, bytesDone: 0, bytesTotal: 0,
      error: null, warnings: [], startedAt: null, finishedAt: null, ...over,
    });
    const found = latestFinishedBackup(
      [
        job({ jobId: 'old', finishedAt: '2026-12-01T03:00:00Z', warnings: ['a'] }),
        job({ jobId: 'new', finishedAt: '2026-12-03T03:00:00Z', warnings: ['b'] }),
        job({ jobId: 'other', folderId: 'f2', finishedAt: '2026-12-04T03:00:00Z' }),
        job({ jobId: 'running', state: 'running', finishedAt: null }),
        null,
      ],
      'f1'
    );
    expect(found?.jobId).toBe('new');
    expect(latestFinishedBackup([], 'f1')).toBeNull();
  });

  test('warning counts read in full words', () => {
    expect(warningsLabel(1)).toBe('1 warning');
    expect(warningsLabel(3)).toBe('3 warnings');
  });

  test('host usage uses the store limit, then the quota, and caps the bar at 100', () => {
    expect(hostUsage({ name: 'Sam', usedBytes: 50, quotaBytes: 200, storeLimitBytes: 100, acceptBackups: true })).toEqual({
      used: 50,
      limit: 100,
      percent: 50,
    });
    expect(hostUsage({ name: 'Sam', usedBytes: 50, quotaBytes: 200, storeLimitBytes: 0, acceptBackups: true }).limit).toBe(200);
    expect(hostUsage({ name: 'Sam', usedBytes: 300, quotaBytes: 0, storeLimitBytes: 100, acceptBackups: true }).percent).toBe(100);
    expect(hostUsage({ name: 'Sam', usedBytes: 9, quotaBytes: 0, storeLimitBytes: 0, acceptBackups: true }).limit).toBe(0);
  });

  test('a folder is named by its label, else its last path segment', () => {
    expect(folderTitle({ label: 'Photos', path: '/x/Pictures' })).toBe('Photos');
    expect(folderTitle({ label: '  ', path: '/home/me/Pictures/' })).toBe('Pictures');
    expect(folderTitle({ label: '', path: 'C:\\Users\\me\\Docs' })).toBe('Docs');
  });

  test('job progress is a percentage only when the total is known', () => {
    expect(jobPercent({ bytesDone: 25, bytesTotal: 100 })).toBe(25);
    expect(jobPercent({ bytesDone: 500, bytesTotal: 100 })).toBe(100);
    expect(jobPercent({ bytesDone: 0, bytesTotal: 0 })).toBeNull();
  });

  test('only queued or running jobs count as active', () => {
    const base = { jobId: 'j', kind: 'backup' as const, folderId: null, versionId: null, phase: null, bytesDone: 0, bytesTotal: 0, error: null, warnings: [], startedAt: null, finishedAt: null };
    expect(hasActiveJobs({ jobs: [{ ...base, state: 'done' }] })).toBe(false);
    expect(hasActiveJobs({ jobs: [{ ...base, state: 'running' }] })).toBe(true);
    expect(hasActiveJobs(null)).toBe(false);
  });

  test('a version found on the host shows its stored size, not 0 B', () => {
    expect(versionSizeLabel({ plainBytes: 2_621_440, cipherBytes: 2_700_000 })).toBe('2.5 MB');
    expect(versionSizeLabel({ plainBytes: null, cipherBytes: 2_621_440 })).toBe('2.5 MB stored');
    expect(versionSizeLabel({ plainBytes: null, cipherBytes: null })).toBe('Size unknown');
  });
});

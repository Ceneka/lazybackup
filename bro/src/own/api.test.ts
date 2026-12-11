import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';

// age passphrase wraps use scrypt; under the full parallel suite a single
// export/import can take longer than bun's 5 s default.
setDefaultTimeout(30_000);
import fs from 'fs/promises';
import { handleOwnApi } from './api';
import { makeRig, makeSourceTree, tempDir, type Rig } from './harness';

const rigs: Rig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const BASE = 'http://127.0.0.1:3789';

async function call(rig: Rig, method: string, path: string, body?: unknown, raw?: string) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json' } };
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) init.body = JSON.stringify(body);
  const res = await handleOwnApi(new Request(`${BASE}${path}`, init), new URL(`${BASE}${path}`), rig.service);
  if (!res) throw new Error('not routed');
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

describe('/api/own routes', () => {
  test('paths outside /api/own are not handled here', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const res = await handleOwnApi(
      new Request(`${BASE}/api/status`),
      new URL(`${BASE}/api/status`),
      rig.service
    );
    expect(res).toBeNull();
  });

  test('state reports connection, key and an empty folder list', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const { status, json } = await call(rig, 'GET', '/api/own/state');
    expect(status).toBe(200);
    expect(json!.connected).toBe(true);
    // A fresh install has no key until the user starts the key wizard (or exports).
    expect((json!.key as Record<string, unknown>).exists).toBe(false);
    expect((json!.key as Record<string, unknown>).confirmedAt).toBeNull();
    expect(json!.folders).toEqual([]);
    expect(json!.jobs).toEqual([]);
  });

  test('creating a folder validates its input and returns the folder', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const dir = await tempDir('lazybro-api-src-');
    dirs.push(dir);
    await makeSourceTree(dir);

    const relative = await call(rig, 'POST', '/api/own/folders', { path: 'docs' });
    expect(relative.status).toBe(400);
    expect(relative.json!.code).toBe('invalid');

    const inside = await call(rig, 'POST', '/api/own/folders', { path: rig.dataDir });
    expect(inside.status).toBe(400);

    const badSchedule = await call(rig, 'POST', '/api/own/folders', { path: dir, schedule: { kind: 'daily', time: '9am' } });
    expect(badSchedule.status).toBe(400);

    const created = await call(rig, 'POST', '/api/own/folders', { path: dir, label: 'Docs', keep: 4 });
    expect(created.status).toBe(201);
    expect(created.json!.label).toBe('Docs');
    expect(created.json!.keep).toBe(4);
    expect(created.json!.schedule).toEqual({ kind: 'daily', time: '03:00' });
    expect((created.json!.versions as Record<string, unknown>).count).toBe(0);

    const dup = await call(rig, 'POST', '/api/own/folders', { path: dir });
    expect(dup.status).toBe(409);
  });

  test('a backup needs key confirmation: 409 with a stable code', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const dir = await tempDir('lazybro-api-src-');
    dirs.push(dir);
    await makeSourceTree(dir);
    const folder = await call(rig, 'POST', '/api/own/folders', { path: dir });
    const id = folder.json!.id as string;
    const blocked = await call(rig, 'POST', `/api/own/folders/${id}/backup`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.json!.code).toBe('key_backup_required');
    expect(typeof blocked.json!.error).toBe('string');
  });

  test('reveal and export through the key endpoints', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const reveal = await call(rig, 'POST', '/api/own/key/reveal', { confirm: true });
    expect(reveal.status).toBe(200);
    const secret = reveal.json!.secretKey as string;
    expect(secret.startsWith('AGE-SECRET-KEY-1')).toBe(true);

    const noConfirm = await call(rig, 'POST', '/api/own/key/reveal', {});
    expect(noConfirm.status).toBe(400);

    const exported = await call(rig, 'POST', '/api/own/key/export', { passphrase: 'long enough passphrase' });
    expect(exported.status).toBe(200);
    expect(exported.json!.filename).toBe('lazybro-key.age');
    expect(String(exported.json!.content)).toContain('BEGIN AGE ENCRYPTED FILE');
  });

  test('the password-manager proof: the whole key pasted back confirms, anything else is different_key', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const reveal = await call(rig, 'POST', '/api/own/key/reveal', { confirm: true });
    const secret = reveal.json!.secretKey as string;

    const last4 = await call(rig, 'POST', '/api/own/key/verify-secret', { secretKey: secret.slice(-4) });
    expect(last4.status).toBe(400);
    expect(last4.json!.code).toBe('different_key');

    const missing = await call(rig, 'POST', '/api/own/key/verify-secret', {});
    expect(missing.status).toBe(400);
    expect(missing.json!.code).toBe('invalid');

    const right = await call(rig, 'POST', '/api/own/key/verify-secret', { secretKey: `${secret}\n` });
    expect(right.status).toBe(200);
    expect(typeof right.json!.confirmedAt).toBe('string');
    const state = await call(rig, 'GET', '/api/own/state');
    expect((state.json!.key as Record<string, unknown>).confirmedAt).toBe(right.json!.confirmedAt);
  });

  test('the key-file proof: the saved file and its passphrase confirm, with stable error codes', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const exported = await call(rig, 'POST', '/api/own/key/export', { passphrase: 'correct horse battery' });
    const content = exported.json!.content as string;

    const wrong = await call(rig, 'POST', '/api/own/key/verify-file', { content, passphrase: 'not the passphrase' });
    expect(wrong.status).toBe(400);
    expect(wrong.json).toEqual({ error: "That passphrase doesn't open this file", code: 'bad_passphrase' });

    const right = await call(rig, 'POST', '/api/own/key/verify-file', { content, passphrase: 'correct horse battery' });
    expect(right.status).toBe(200);
    expect(typeof right.json!.confirmedAt).toBe('string');
    const state = await call(rig, 'GET', '/api/own/state');
    expect((state.json!.key as Record<string, unknown>).confirmedAt).toBe(right.json!.confirmedAt);
  });

  test('a key file from a different key is refused as different_key', async () => {
    const donor = await makeRig();
    rigs.push(donor);
    const exported = await call(donor, 'POST', '/api/own/key/export', { passphrase: 'correct horse battery' });

    const rig = await makeRig();
    rigs.push(rig);
    await call(rig, 'POST', '/api/own/key/reveal', { confirm: true }); // creates the key, as the wizard does
    const other = await call(rig, 'POST', '/api/own/key/verify-file', {
      content: exported.json!.content,
      passphrase: 'correct horse battery',
    });
    expect(other.status).toBe(400);
    expect(other.json).toEqual({ error: 'This file holds a different backup key', code: 'different_key' });
  });

  test('verify routes refuse oversized bodies and missing fields', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const huge = JSON.stringify({ content: 'A'.repeat(70 * 1024), passphrase: 'correct horse battery' });
    const big = await call(rig, 'POST', '/api/own/key/verify-file', undefined, huge);
    expect(big.status).toBe(413);

    const hugeSecret = JSON.stringify({ secretKey: 'A'.repeat(70 * 1024) });
    const bigSecret = await call(rig, 'POST', '/api/own/key/verify-secret', undefined, hugeSecret);
    expect(bigSecret.status).toBe(413);

    await call(rig, 'POST', '/api/own/key/reveal', { confirm: true }); // creates the key, as the wizard does
    const noFile = await call(rig, 'POST', '/api/own/key/verify-file', { passphrase: 'correct horse battery' });
    expect(noFile.status).toBe(400);
    expect(noFile.json!.code).toBe('invalid');
  });

  test('the old last-four confirm route is gone', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const gone = await call(rig, 'POST', '/api/own/key/confirm', { last4: 'ABCD' });
    expect(gone.status).toBe(404);
  });

  test('bad bodies, wrong methods and unknown routes get JSON errors', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const notJson = await call(rig, 'POST', '/api/own/folders', undefined, '{nope');
    expect(notJson.status).toBe(400);
    expect(String(notJson.json!.error)).toContain('valid JSON');

    const array = await call(rig, 'POST', '/api/own/folders', undefined, '[1,2]');
    expect(array.status).toBe(400);

    const wrongMethod = await call(rig, 'PUT', '/api/own/state');
    expect(wrongMethod.status).toBe(405);

    const unknown = await call(rig, 'GET', '/api/own/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.json!.error).toBe('Not found');

    const missingJob = await call(rig, 'GET', '/api/own/jobs/does-not-exist');
    expect(missingJob.status).toBe(404);
  });

  test('import takes a key file or a key string and refuses junk', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const junk = await call(rig, 'POST', '/api/own/key/import', { secretKey: 'not-a-key' });
    expect(junk.status).toBe(400);
    const nothing = await call(rig, 'POST', '/api/own/key/import', {});
    expect(nothing.status).toBe(400);
  });
});

describe('/api/own recover and folder delete contract', () => {
  test('POST /api/own/recover returns the counts; without a key it is key_missing (409)', async () => {
    const rig = await makeRig();
    rigs.push(rig);
    const none = await call(rig, 'POST', '/api/own/recover', {});
    expect(none.status).toBe(409);
    expect(none.json!.code).toBe('key_missing');

    await rig.service.state();
    await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
    const ok = await call(rig, 'POST', '/api/own/recover', {});
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ folders: 0, versions: 0, skipped: 0 });
  });

  test('a folder with copies on the host is refused without an explicit choice (409 remote_copies_remain)', async () => {
    const rig = await makeRig({ partBytes: 64 * 1024 });
    rigs.push(rig);
    await rig.service.state();
    await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
    const dir = await tempDir('lazybro-api-del-');
    dirs.push(dir);
    await makeSourceTree(dir);
    const folder = await rig.service.addFolder({ path: dir });
    rig.service.startBackup(folder.id);
    await rig.service.drain();

    const refused = await call(rig, 'DELETE', `/api/own/folders/${folder.id}`, {});
    expect(refused.status).toBe(409);
    expect(refused.json!.code).toBe('remote_copies_remain');

    const kept = await call(rig, 'DELETE', `/api/own/folders/${folder.id}`, { deleteRemote: false, keepRemote: true });
    expect(kept.status).toBe(200);
    expect(kept.json).toEqual({ removed: true, remoteRemoved: false, remoteKept: true });
  }, 60_000);
});

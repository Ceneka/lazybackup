// A small in-memory stand-in for the agent's /api/own/* routes, for UI tests.
// It answers with the contract's shapes and error codes, records every call,
// and replaces globalThis.fetch while installed. Test-only: nothing in the app
// imports it.

import type { OwnFolder, OwnJob, OwnState, OwnVersion, RecoverResult } from '../lib/own';

export type FakeCall = {
  method: string;
  path: string;
  body: unknown;
  token: string;
  csrf: string | null;
};

export type OwnFake = {
  state: OwnState;
  calls: FakeCall[];
  /** Secret key the fake reveals and confirms against. */
  secretKey: string;
  /** What the next recovery reports (the host's folders and backups for this key). */
  recovery: RecoverResult;
  install(): void;
  uninstall(): void;
};

export const FAKE_SECRET = 'AGE-SECRET-KEY-1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LFAKEXYZ2344';
/** The passphrase the fake's key file opens with. */
export const FAKE_PASSPHRASE = 'correct horse battery';

export function createOwnFake(overrides: Partial<OwnState> = {}): OwnFake {
  const state: OwnState = {
    connected: true,
    host: { name: 'Sam', usedBytes: 0, quotaBytes: 0, storeLimitBytes: 0, acceptBackups: true },
    key: { exists: false, recipient: null, confirmedAt: null },
    folders: [],
    jobs: [],
    ...overrides,
  };
  const calls: FakeCall[] = [];
  const fake = { recovery: { folders: 0, versions: 0, skipped: 0 } as RecoverResult };
  const versions = new Map<string, OwnVersion[]>();
  const jobs = new Map<string, OwnJob>();
  let seq = 1;
  const realFetch = globalThis.fetch;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fail = (status: number, error: string, code?: string) => json(status, code ? { error, code } : { error });

  const newJob = (partial: Partial<OwnJob>): OwnJob => {
    const job: OwnJob = {
      jobId: `job-${seq++}`,
      kind: 'backup',
      folderId: null,
      versionId: null,
      state: 'queued',
      phase: null,
      bytesDone: 0,
      bytesTotal: 0,
      error: null,
      warnings: [],
      startedAt: null,
      finishedAt: null,
      ...partial,
    };
    jobs.set(job.jobId, job);
    state.jobs = [...jobs.values()];
    return job;
  };

  async function handle(url: string, init: RequestInit): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const { pathname, search } = new URL(url, 'http://127.0.0.1');
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathname + search, body, token: headers['X-LazyBro-Token'] ?? '', csrf: headers['X-LazyBro-CSRF'] ?? null });

    if (method === 'GET' && pathname === '/api/own/state') return json(200, state);

    if (method === 'POST' && pathname === '/api/own/folders') {
      const folder: OwnFolder = {
        id: `f${seq++}`,
        label: body.label ?? '',
        path: body.path,
        keep: body.keep ?? 3,
        schedule: body.schedule ?? { kind: 'daily', time: '03:00' },
        enabled: true,
        nextDueAt: null,
        lastRunAt: null,
        lastError: null,
        lastErrorCode: null,
        lastWarning: null,
        versions: { count: 0, latestAt: null, bytes: 0 },
      };
      state.folders = [...state.folders, folder];
      return json(201, folder);
    }

    const folderMatch = /^\/api\/own\/folders\/([^/]+)(\/backup|\/versions)?$/.exec(pathname);
    if (folderMatch) {
      const [, id, sub] = folderMatch;
      const folder = state.folders.find((f) => f.id === id);
      if (!folder) return fail(404, 'No such folder');
      if (method === 'PATCH' && !sub) {
        Object.assign(folder, body);
        return json(200, folder);
      }
      if (method === 'DELETE' && !sub) {
        const hasVersions = (versions.get(id)?.length ?? 0) > 0;
        if (hasVersions && !body?.deleteRemote && !body?.keepRemote) {
          return fail(409, 'This folder still has copies on your friend’s LazyBackup.', 'remote_copies_remain');
        }
        state.folders = state.folders.filter((f) => f.id !== id);
        return json(200, { removed: true, remoteRemoved: body?.deleteRemote === true, remoteKept: body?.keepRemote === true });
      }
      if (method === 'POST' && sub === '/backup') {
        if (!state.key.confirmedAt) return fail(409, 'Save your backup key first.', 'key_backup_required');
        const job = newJob({ kind: 'backup', folderId: id, state: 'running', phase: 'Packing files' });
        return json(202, { jobId: job.jobId });
      }
      if (method === 'GET' && sub === '/versions') return json(200, versions.get(id) ?? []);
    }

    const versionMatch = /^\/api\/own\/versions\/([^/]+)(\/restore)?$/.exec(pathname);
    if (versionMatch) {
      const [, vid, sub] = versionMatch;
      if (method === 'DELETE' && !sub) return json(200, { ok: true });
      if (method === 'POST' && sub === '/restore') {
        if (body.targetDir === '/taken') return fail(409, 'That folder already has files in it.');
        const job = newJob({ kind: 'restore', versionId: vid, state: 'done', bytesDone: 10, bytesTotal: 10 });
        return json(202, { jobId: job.jobId });
      }
    }

    const jobMatch = /^\/api\/own\/jobs\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && jobMatch) {
      const job = jobs.get(jobMatch[1]);
      return job ? json(200, job) : fail(404, 'No such job');
    }

    if (method === 'POST' && pathname === '/api/own/key/export') {
      if (String(body?.passphrase ?? '').length < 12) return fail(400, 'Use at least 12 characters.');
      return json(200, { filename: 'lazybro-key.age', content: '-----BEGIN AGE ENCRYPTED FILE-----\nfake\n-----END AGE ENCRYPTED FILE-----\n' });
    }
    if (method === 'POST' && pathname === '/api/own/key/reveal') {
      if (body?.confirm !== true) return fail(400, 'Confirm first.');
      state.key = { ...state.key, exists: true };
      return json(200, { secretKey: FAKE_SECRET });
    }
    if (method === 'POST' && pathname === '/api/own/key/verify-file') {
      if (typeof body?.content !== 'string' || !body.content.trim()) return fail(400, 'Choose the LazyBro key file.', 'invalid');
      if (body?.passphrase !== FAKE_PASSPHRASE) return fail(400, "That passphrase doesn't open this file", 'bad_passphrase');
      state.key = { ...state.key, exists: true, confirmedAt: '2026-12-04T10:00:00Z' };
      return json(200, { confirmedAt: state.key.confirmedAt });
    }
    if (method === 'POST' && pathname === '/api/own/key/verify-secret') {
      const pasted = String(body?.secretKey ?? '').replace(/\s+/g, '');
      if (pasted !== FAKE_SECRET) {
        return fail(400, "That isn't your backup key. Paste the whole key from your password manager.", 'different_key');
      }
      state.key = { ...state.key, exists: true, confirmedAt: '2026-12-04T10:00:00Z' };
      return json(200, { confirmedAt: state.key.confirmedAt });
    }
    if (method === 'POST' && pathname === '/api/own/key/import') {
      if (!body?.secretKey && !body?.content) return fail(400, 'Nothing to import.');
      const hadKey = state.key.exists && Boolean(state.key.confirmedAt);
      if (hadKey && !body?.replace) return fail(409, 'This install already has a different LazyBro key.', 'key_exists');
      state.key = { exists: true, recipient: 'age1fake', confirmedAt: '2026-12-04T10:00:00Z' };
      return json(200, { ok: true, unchanged: false, recipient: 'age1fake', confirmedAt: state.key.confirmedAt, recovered: fake.recovery });
    }
    if (method === 'POST' && pathname === '/api/own/recover') {
      return json(200, fake.recovery);
    }

    return fail(404, `No fake route for ${method} ${pathname}`);
  }

  const fetchFake = ((url: string, init: RequestInit = {}) => handle(String(url), init)) as typeof fetch;

  return {
    state,
    calls,
    secretKey: FAKE_SECRET,
    get recovery() {
      return fake.recovery;
    },
    set recovery(value: RecoverResult) {
      fake.recovery = value;
    },

    install() {
      globalThis.fetch = fetchFake;
    },
    uninstall() {
      globalThis.fetch = realFetch;
    },
  };
}

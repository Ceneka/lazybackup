// Cross-platform smoke test for a compiled LazyBro binary.
//
//   bun run scripts/smoke-binary.ts <path-to-lazybro>
//
// Starts the binary in desktop mode (so it never opens a browser and prints the
// tray-shell protocol line with its loopback URL and token), then checks:
// - the embedded UI is served (<html);
// - the local API answers (GET /api/status and /api/health);
// - it uses SQLite (adding a folder writes into lazybro.sqlite);
// - age passphrase key export/import works inside the binary;
// - when a non-loopback local IPv4 is available, a real own-backup round trip
//   against a fake LazyBackup host exercises tar + gzip + age + upload/restore
//   (mandatory when CI is set);
// - POST /api/quit cleanly stops it.
//
// Timeouts are bounded and the binary log is printed when a check fails.

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';

const HOST_TOKEN = `lbpeer_${'ab'.repeat(32)}`;
const NONCE = randomBytes(16).toString('hex');
const STARTUP_TIMEOUT_MS = 20_000;
const JOB_TIMEOUT_MS = 30_000;
const QUIT_TIMEOUT_MS = 10_000;
const AGE_HEADER = Buffer.from('age-encryption.org/v1\n');

function fail(message: string): never {
  throw new Error(message);
}

/**
 * The backup round trip needs a non-loopback address the binary can reach. A
 * developer machine may not have one, but in CI a skip would hide a broken
 * binary (a failed fetch looks the same as a missing network), so it fails.
 */
function skipRoundTrip(reason: string): void {
  if (process.env.CI) fail(`own-backup round trip could not run: ${reason}`);
  console.warn(`smoke: ${reason}; skipping the own-backup round trip`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function findLanIpv4(): string | null {
  const candidates: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of (entries ?? []) as Array<{
      family?: string | number;
      internal?: boolean;
      address: string;
    }>) {
      const family = typeof entry.family === 'string' ? entry.family : String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (entry.internal) continue;
      if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue;
      candidates.push(entry.address);
    }
  }
  const privateFirst = candidates.find(
    (ip) =>
      ip.startsWith('10.') ||
      ip.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
  return privateFirst ?? candidates[0] ?? null;
}

type FakeHost = {
  url: string;
  objects: Map<string, Uint8Array>;
  stop(): void;
};

function startFakeHost(bindIp: string): FakeHost {
  const objects = new Map<string, Uint8Array>();
  const usedBytes = () => [...objects.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);

  const server = Bun.serve({
    hostname: '0.0.0.0',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/peers/agent/ping') {
        if (req.method === 'POST') return json({ ok: true });
        if (req.method === 'GET') {
          return json({
            peerId: 'smoke-peer',
            quotaBytes: 64 * 1024 * 1024,
            usedBytes: usedBytes(),
            storeLimitBytes: null,
            acceptBackups: true,
          });
        }
        return json({ error: 'method' }, 405);
      }
      if (url.pathname === '/api/peers/agent/work' && req.method === 'GET') {
        return json({ pulls: [], recalls: [], deletes: [] });
      }
      if (url.pathname === '/api/peers/agent/inventory' && req.method === 'POST') {
        return json({ ok: true });
      }
      if (!url.pathname.startsWith('/api/peers/store')) return json({ error: 'not found' }, 404);
      if (req.headers.get('authorization') !== `Bearer ${HOST_TOKEN}`) {
        return json({ error: 'unauthorized' }, 401);
      }

      if (req.method === 'PUT' && url.pathname === '/api/peers/store') {
        const key = url.searchParams.get('key') ?? '';
        if (!/^v1\/[fk]\//.test(key)) return json({ error: 'bad key' }, 400);
        const bytes = new Uint8Array(await req.arrayBuffer());
        const declared = req.headers.get('content-length');
        if (declared !== null && Number(declared) !== bytes.byteLength) {
          return json({ error: 'length mismatch' }, 400);
        }
        const sha = createHash('sha256').update(bytes).digest('hex');
        const claimed = req.headers.get('x-lazybro-sha256');
        if (claimed && claimed !== sha) return json({ error: 'checksum mismatch' }, 422);
        if (req.headers.get('x-lazybro-create-only') === '1' && objects.has(key)) {
          return json({ error: 'exists' }, 409);
        }
        if (usedBytes() + bytes.byteLength > 64 * 1024 * 1024) {
          return json({ error: 'Peer quota exceeded' }, 400);
        }
        objects.set(key, bytes);
        return json({ size: bytes.byteLength, usedBytes: usedBytes(), sha256: sha });
      }

      if (req.method === 'GET' && url.pathname === '/api/peers/store' && url.searchParams.has('key')) {
        const bytes = objects.get(url.searchParams.get('key') ?? '');
        if (!bytes) return json({ error: 'not found' }, 404);
        return new Response(Buffer.from(bytes), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
          },
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/peers/store') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 500), 500);
        const cursor = url.searchParams.get('cursor') ?? '';
        const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
        const start = cursor ? keys.findIndex((key) => key > cursor) : 0;
        const from = start < 0 ? keys.length : start;
        const page = keys.slice(from, from + limit);
        const next = from + limit < keys.length ? page[page.length - 1]! : null;
        return json({
          peerId: 'smoke-peer',
          quotaBytes: 64 * 1024 * 1024,
          usedBytes: usedBytes(),
          storeLimitBytes: null,
          acceptBackups: true,
          objects: page.map((key) => ({
            key,
            size: objects.get(key)!.byteLength,
            mtime: 0,
          })),
          nextCursor: next,
        });
      }

      if (req.method === 'DELETE' && url.pathname === '/api/peers/store') {
        const key = url.searchParams.get('key') ?? '';
        if (!objects.delete(key)) return json({ error: 'not found' }, 404);
        return json({ deleted: 1, usedBytes: usedBytes() });
      }

      if (req.method === 'POST' && url.pathname === '/api/peers/store/delete') {
        const body = (await req.json()) as { keys?: unknown };
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
        let deleted = 0;
        for (const key of keys) if (objects.delete(key)) deleted += 1;
        return json({ deleted, usedBytes: usedBytes() });
      }

      return json({ error: 'not found' }, 404);
    },
  });

  return {
    url: `http://${bindIp}:${server.port}`,
    objects,
    stop: () => server.stop(true),
  };
}

async function pump(
  stream: ReadableStream<Uint8Array> | undefined,
  onText: (text: string) => void
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onText(decoder.decode(value, { stream: true }));
    }
  } catch {
    /* stream closes when the process exits */
  }
  const tail = decoder.decode();
  if (tail) onText(tail);
}

type ApiResult = { status: number; text: string; json: any };

async function api(
  base: string,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  apiPath: string,
  body?: unknown,
  timeoutMs = 10_000
): Promise<ApiResult> {
  const headers: Record<string, string> = { 'x-lazybro-token': token };
  if (method !== 'GET') {
    headers['x-lazybro-csrf'] = '1';
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${base}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* caller reports the raw text */
  }
  return { status: res.status, text, json: parsed };
}

async function expectApi(
  base: string,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  apiPath: string,
  body?: unknown
): Promise<any> {
  const result = await api(base, token, method, apiPath, body);
  if (result.status < 200 || result.status >= 300) {
    fail(`${method} ${apiPath} -> HTTP ${result.status}: ${result.text.slice(0, 400)}`);
  }
  return result.json;
}

function writeTree(root: string): void {
  mkdirSync(path.join(root, 'nested', 'deep'), { recursive: true });
  mkdirSync(path.join(root, 'empty'), { recursive: true });
  writeFileSync(path.join(root, 'hello.txt'), 'hello from the AOT smoke test\n');
  writeFileSync(path.join(root, 'nested', 'deep', 'data.bin'), randomBytes(160 * 1024));
  writeFileSync(path.join(root, 'nested', 'ñandú-ü.txt'), 'unicode name\n');
}

function treeDigest(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = rel ? path.join(root, rel) : root;
  for (const name of readdirSync(dir).sort()) {
    const childRel = rel ? path.join(rel, name) : name;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out[`${childRel}/`] = 'dir';
      Object.assign(out, treeDigest(root, childRel));
    } else if (st.isFile()) {
      out[childRel] = createHash('sha256').update(readFileSync(full)).digest('hex');
    } else {
      out[childRel] = `other:${st.mode}`;
    }
  }
  return out;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

async function waitJob(base: string, token: string, jobId: string): Promise<any> {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  for (;;) {
    const job = await expectApi(base, token, 'GET', `/api/own/jobs/${encodeURIComponent(jobId)}`);
    if (job && (job.state === 'done' || job.state === 'failed')) return job;
    if (Date.now() >= deadline) {
      fail(`job ${jobId} did not finish within ${JOB_TIMEOUT_MS}ms (last state: ${JSON.stringify(job)})`);
    }
    await sleep(100);
  }
}

function readOptional(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

async function waitExit(proc: ReturnType<typeof Bun.spawn>, timeoutMs: number): Promise<number | null> {
  return Promise.race([
    proc.exited,
    sleep(timeoutMs).then(() => null),
  ]);
}

async function main(): Promise<void> {
  const binaryArg = process.argv[2];
  if (!binaryArg) fail('usage: bun run scripts/smoke-binary.ts <path-to-lazybro>');
  const binary = path.resolve(binaryArg);
  if (!existsSync(binary)) fail(`binary not found: ${binary}`);

  const workDir = mkdtempSync(path.join(os.tmpdir(), 'lazybro-smoke-'));
  const dataDir = path.join(workDir, 'data');
  const shareDir = path.join(workDir, 'share');
  const sourceDir = path.join(workDir, 'source');
  const restoreDir = path.join(workDir, 'restored');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(shareDir, { recursive: true, mode: 0o700 });
  writeTree(sourceDir);

  const localToken = randomBytes(32).toString('base64url');
  const lanIp = findLanIpv4();
  let host: FakeHost | null = null;
  if (lanIp) {
    try {
      host = startFakeHost(lanIp);
    } catch (error) {
      skipRoundTrip(
        `could not start the fake host on ${lanIp}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  } else {
    skipRoundTrip('no non-loopback IPv4 address');
  }

  // Pre-write config.json so the own-backup API is "connected" to the fake host.
  writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify(
      {
        dataDir,
        shareDir,
        port: 0,
        label: 'Smoke',
        pollIntervalMs: 600_000,
        hostBaseUrl: host?.url ?? null,
        outboundToken: host ? HOST_TOKEN : null,
        localPeerId: host ? 'smoke-local' : null,
        remotePeerId: host ? 'smoke-remote' : null,
        remoteLabel: host ? 'SmokeHost' : null,
        quotaBytes: host ? 64 * 1024 * 1024 : 0,
        ageRecipient: null,
        clientId: 'smoke-client-id-000000000000',
        keyBackupConfirmedAt: null,
        hostStoreLimitBytes: null,
        hostAcceptBackups: null,
        hostStoredBytes: 0,
        autostartPrompted: false,
        onboardingDone: true,
        openUiOnStart: false,
        localApiToken: localToken,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.LAZYBRO_DATA_DIR = dataDir;
  env.LAZYBRO_SHARE_DIR = shareDir;
  env.LAZYBRO_PORT = '0';
  env.LAZYBRO_UPDATE_CHECK = '0';
  env.LAZYBRO_AUTOSTART = '1';
  env.LAZYBRO_DESKTOP = '1';
  env.LAZYBRO_DESKTOP_NONCE = NONCE;
  // Small parts: the backup test packs, encrypts and uploads several objects.
  env.LAZYBRO_PART_BYTES = '32768';

  let stdout = '';
  let stderr = '';
  let base = '';
  let token = '';
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let failed: Error | null = null;

  try {
    proc = Bun.spawn([binary], {
      cwd: workDir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdoutPump = pump(proc.stdout as ReadableStream<Uint8Array>, (text) => {
      stdout += text;
    });
    const stderrPump = pump(proc.stderr as ReadableStream<Uint8Array>, (text) => {
      stderr += text;
    });

    let ready: { event?: string; nonce?: string; url?: string; token?: string } | null = null;
    const readyDeadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < readyDeadline) {
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith('LAZYBRO_DESKTOP ')) continue;
        try {
          const parsed = JSON.parse(line.slice('LAZYBRO_DESKTOP '.length));
          if (parsed && parsed.event === 'ready') ready = parsed;
        } catch {
          /* not our line yet */
        }
      }
      if (ready) break;
      if ((await waitExit(proc, 0)) !== null) break;
      await sleep(25);
    }
    if (!ready) {
      fail(`binary did not print a ready protocol line within ${STARTUP_TIMEOUT_MS}ms`);
    }
    if (ready.nonce !== NONCE) fail(`protocol line nonce mismatch: ${String(ready.nonce)}`);
    if (typeof ready.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.url)) {
      fail(`protocol line has an invalid url: ${String(ready.url)}`);
    }
    if (typeof ready.token !== 'string' || !ready.token) fail('protocol line has no API token');
    base = ready.url;
    token = ready.token;
    if (token !== localToken) fail('protocol line token does not match the configured local API token');

    // UI
    const uiRes = await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) });
    const uiText = await uiRes.text();
    if (!uiRes.ok) fail(`GET / -> HTTP ${uiRes.status}`);
    if (!uiText.includes('<html')) fail('GET / did not return the embedded UI page');

    // API
    const health = await expectApi(base, token, 'GET', '/api/health');
    if (!health || health.ok !== true) fail('GET /api/health did not return {ok:true}');
    const status = await expectApi(base, token, 'GET', '/api/status');
    if (!status || typeof status.version !== 'string' || !status.version) {
      fail('GET /api/status has no version');
    }
    if (status.config?.shareDir !== shareDir) {
      fail(`GET /api/status reported shareDir ${JSON.stringify(status.config?.shareDir)}`);
    }
    if (status.desktop !== true) fail('GET /api/status did not report desktop mode');

    // SQLite: the folder created through the API must be stored in lazybro.sqlite.
    const folder = await expectApi(base, token, 'POST', '/api/own/folders', {
      path: sourceDir,
      label: 'Smoke folder',
    });
    if (!folder || typeof folder.id !== 'string') fail('POST /api/own/folders returned no id');
    await expectApi(base, token, 'PATCH', `/api/own/folders/${encodeURIComponent(folder.id)}`, {
      enabled: false,
    });
    const dbFile = path.join(dataDir, 'lazybro.sqlite');
    if (!existsSync(dbFile)) fail(`SQLite database was not created at ${dbFile}`);
    {
      const db = new Database(dbFile);
      try {
        const row = db
          .query('SELECT id FROM own_folders WHERE id = ?')
          .get(folder.id) as { id?: string } | null;
        if (!row || row.id !== folder.id) fail('folder row was not found in SQLite');
        const version = db.query('PRAGMA user_version').get() as { user_version?: number };
        if (Number(version.user_version ?? 0) < 2) fail('SQLite schema was not migrated');
      } finally {
        db.close();
      }
    }

    // Real age passphrase encryption + decryption in the binary (scrypt key file).
    const revealed = await expectApi(base, token, 'POST', '/api/own/key/reveal', { confirm: true });
    if (!revealed || typeof revealed.secretKey !== 'string') {
      fail('POST /api/own/key/reveal returned no key');
    }
    const passphrase = 'smoke-passphrase-123';
    const exported = await expectApi(base, token, 'POST', '/api/own/key/export', { passphrase });
    if (!exported || typeof exported.content !== 'string' || !exported.content.trim()) {
      fail('POST /api/own/key/export returned no key file');
    }
    if (exported.content.includes(revealed.secretKey)) {
      fail('exported key file leaked the plaintext secret');
    }
    const verified = await expectApi(base, token, 'POST', '/api/own/key/verify-file', {
      content: exported.content,
      passphrase,
    });
    if (!verified || typeof verified.confirmedAt !== 'string') {
      fail('POST /api/own/key/verify-file did not confirm the key file');
    }

    // Real backup + restore (tar + gzip + age) against the fake host.
    if (host) {
      const started = await expectApi(
        base,
        token,
        'POST',
        `/api/own/folders/${encodeURIComponent(folder.id)}/backup`,
        {}
      );
      if (!started || typeof started.jobId !== 'string') fail('backup start returned no jobId');
      const job = await waitJob(base, token, started.jobId);
      if (job.state !== 'done') {
        const message = typeof job.error === 'string' ? job.error : JSON.stringify(job);
        const networkFailure =
          job.code === 'host_error' &&
          /could not reach|could not connect|blocked|timed out|econn|fetch failed|refused/i.test(message);
        if (networkFailure) {
          skipRoundTrip(`fake host not reachable from the binary (${message})`);
        } else {
          fail(`backup job failed (${job.code ?? 'error'}): ${message}`);
        }
      } else {
        const objects = [...host.objects.entries()].sort(([a], [b]) => a.localeCompare(b));
        const parts = objects.filter(([key]) => /\/part-\d{4}\.age$/.test(key));
        const manifests = objects.filter(([key]) => /\/manifest\.age$/.test(key));
        if (parts.length < 2) fail(`expected multiple upload parts, got ${parts.length}`);
        if (manifests.length !== 1) fail(`expected one manifest upload, got ${manifests.length}`);
        for (const [key, bytes] of objects) {
          if (!/^v1\/f\/[A-Za-z0-9_-]{16}\/\d{8}T\d{6}Z-[0-9a-f]{4}\/(part-\d{4}\.age|manifest\.age)$/.test(key)) {
            fail(`uploaded object has an unexpected key: ${key}`);
          }
          if (bytes.byteLength < AGE_HEADER.byteLength || !Buffer.from(bytes.subarray(0, AGE_HEADER.byteLength)).equals(AGE_HEADER)) {
            fail(`uploaded object ${key} is not age-encrypted`);
          }
        }

        const versions = await expectApi(
          base,
          token,
          'GET',
          `/api/own/folders/${encodeURIComponent(folder.id)}/versions`
        );
        if (!Array.isArray(versions)) fail('versions endpoint did not return an array');
        const complete = versions.find((v) => v && v.status === 'complete');
        if (!complete || typeof complete.id !== 'string') fail('backup produced no complete version');

        const restoreStart = await expectApi(
          base,
          token,
          'POST',
          `/api/own/versions/${encodeURIComponent(complete.id)}/restore`,
          { targetDir: restoreDir }
        );
        if (!restoreStart || typeof restoreStart.jobId !== 'string') {
          fail('restore start returned no jobId');
        }
        const restoreJob = await waitJob(base, token, restoreStart.jobId);
        if (restoreJob.state !== 'done') {
          fail(
            `restore job failed (${restoreJob.code ?? 'error'}): ${
              typeof restoreJob.error === 'string' ? restoreJob.error : JSON.stringify(restoreJob)
            }`
          );
        }
        const expected = treeDigest(sourceDir);
        const actual = treeDigest(restoreDir);
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          fail('restored tree does not match the source tree');
        }
      }
    }

    // Clean shutdown: /api/quit stops the server and exits 0.
    const quit = await expectApi(base, token, 'POST', '/api/quit', {});
    if (!quit || quit.ok !== true) fail('POST /api/quit did not return {ok:true}');
    const code = await waitExit(proc, QUIT_TIMEOUT_MS);
    if (code === null) fail(`binary did not exit within ${QUIT_TIMEOUT_MS}ms after /api/quit`);
    if (code !== 0) fail(`binary exited with code ${code} after /api/quit`);

    await Promise.race([stdoutPump, stderrPump, sleep(500)]);
    const checks = ['ui', 'api', 'sqlite', 'age-key', 'quit'];
    if (host && host.objects.size > 0) checks.push('backup+restore');
    console.log(`smoke: OK ${binary} (${checks.join(', ')})`);
  } catch (error) {
    failed = error instanceof Error ? error : new Error(String(error));
  } finally {
    if (proc && (await waitExit(proc, 0)) === null) {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      await waitExit(proc, 2_000);
    }
    if (host) host.stop();
    if (failed) {
      console.error(`smoke: FAILED ${binary}: ${failed.message}`);
      console.error('--- binary stdout ---');
      console.error(stdout.trim() || '(empty)');
      console.error('--- binary stderr ---');
      console.error(stderr.trim() || '(empty)');
      const log = readOptional(path.join(dataDir, 'lazybro.log'));
      console.error('--- lazybro.log ---');
      console.error(log.trim() || '(empty)');
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* Windows may keep a handle briefly; temp cleanup is best effort */
    }
  }
  if (failed) process.exit(1);
}

await main();

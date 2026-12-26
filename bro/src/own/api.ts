import { JsonLimitError, readRequestJson } from '../json-limit';
import { errorMessage, OwnError } from './errors';
import type { OwnService } from './service';

const SMALL_BODY = 64 * 1024;
const KEY_BODY = 256 * 1024;
const ID_MAX = 200;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function methodNotAllowed(): Response {
  return json({ error: 'Method not allowed' }, 405);
}

function notFound(): Response {
  return json({ error: 'Not found' }, 404);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OwnError('invalid', 'Send a JSON object.');
  }
  return value as Record<string, unknown>;
}

function pathId(raw: string | undefined): string {
  if (!raw || raw.length > ID_MAX) throw new OwnError('not_found', 'Not found');
  return decodeURIComponent(raw);
}

async function body(req: Request, max = SMALL_BODY): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await readRequestJson(req, max);
  } catch (error) {
    if (error instanceof SyntaxError) throw new OwnError('invalid', 'The request body is not valid JSON.');
    throw error;
  }
  return asObject(parsed);
}

/**
 * Local API for own backups (/api/own/*). The caller has already checked the
 * local API token, Host, Origin and CSRF header, and JSON content type. This
 * returns null for paths outside /api/own/ so the main router can continue.
 */
export async function handleOwnApi(req: Request, url: URL, service: OwnService): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/own/')) return null;
  try {
    return await route(req, url, service);
  } catch (error) {
    if (error instanceof OwnError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof JsonLimitError) return json({ error: error.message }, 413);
    return json({ error: errorMessage(error, 'Something went wrong') }, 500);
  }
}

async function route(req: Request, url: URL, svc: OwnService): Promise<Response> {
  const method = req.method.toUpperCase();
  const segments = url.pathname.slice('/api/own/'.length).split('/').filter(Boolean);
  const [head, a, b] = segments;

  if (head === 'state' && segments.length === 1) {
    if (method !== 'GET') return methodNotAllowed();
    return json(await svc.state());
  }

  if (head === 'folders' && segments.length === 1) {
    if (method !== 'POST') return methodNotAllowed();
    const input = await body(req);
    const folder = await svc.addFolder({
      path: input.path,
      label: input.label,
      keep: input.keep,
      schedule: input.schedule,
    });
    return json(folder, 201);
  }

  if (head === 'folders' && segments.length === 2 && a) {
    const id = pathId(a);
    if (method === 'PATCH') {
      const input = await body(req);
      return json(svc.updateFolder(id, input));
    }
    if (method === 'DELETE') {
      // deleteRemote removes the host copies; keepRemote leaves them there. One of them is required
      // when the folder has versions (otherwise 409 remote_copies_remain).
      const input = await body(req);
      return json(
        await svc.deleteFolder(id, {
          deleteRemote: input.deleteRemote === true,
          keepRemote: input.keepRemote === true,
        })
      );
    }
    return methodNotAllowed();
  }

  if (head === 'folders' && segments.length === 3 && a && b === 'backup') {
    if (method !== 'POST') return methodNotAllowed();
    // acceptEmpty: store the folder even though it has no files and earlier versions do.
    const input = await body(req);
    const { job, created } = svc.startBackup(pathId(a), { acceptEmpty: input.acceptEmpty === true });
    return json({ jobId: job.jobId, job, created }, 202);
  }

  if (head === 'folders' && segments.length === 3 && a && b === 'versions') {
    if (method !== 'GET') return methodNotAllowed();
    const refresh = url.searchParams.get('refresh') === '1';
    return json(await svc.listFolderVersions(pathId(a), { refresh }));
  }

  if (head === 'versions' && segments.length === 2 && a) {
    if (method !== 'DELETE') return methodNotAllowed();
    return json(await svc.deleteVersion(pathId(a)));
  }

  if (head === 'versions' && segments.length === 3 && a && b === 'restore') {
    if (method !== 'POST') return methodNotAllowed();
    const input = await body(req);
    const { job } = await svc.startRestore(pathId(a), input.targetDir);
    return json({ jobId: job.jobId, job }, 202);
  }

  if (head === 'jobs' && segments.length === 2 && a) {
    if (method !== 'GET') return methodNotAllowed();
    const job = svc.getJob(pathId(a));
    if (!job) throw new OwnError('not_found', 'That job was not found.');
    return json(job);
  }

  if (head === 'recover' && segments.length === 1) {
    if (method !== 'POST') return methodNotAllowed();
    await body(req);
    return json(await svc.recoverFromHost());
  }

  if (head === 'key' && segments.length === 2 && a) {
    if (method !== 'POST') return methodNotAllowed();
    if (a === 'export') {
      const input = await body(req, SMALL_BODY);
      return json(await svc.exportKey(input.passphrase));
    }
    if (a === 'reveal') {
      const input = await body(req);
      if (input.confirm !== true) {
        throw new OwnError('invalid', 'Confirm that you want to show the key.');
      }
      return json({ secretKey: await svc.revealKey() });
    }
    if (a === 'verify-file') {
      // The key file is small (a few hundred bytes); the shared 64 KiB ceiling is the limit.
      const input = await body(req, SMALL_BODY);
      return json({ confirmedAt: await svc.verifyKeyFile({ content: input.content, passphrase: input.passphrase }) });
    }
    if (a === 'verify-secret') {
      const input = await body(req, SMALL_BODY);
      return json({ confirmedAt: await svc.verifyKeySecret({ secretKey: input.secretKey }) });
    }
    if (a === 'import') {
      const input = await body(req, KEY_BODY);
      const result = await svc.importKey({
        content: input.content,
        passphrase: input.passphrase,
        secretKey: input.secretKey,
        replace: input.replace,
      });
      return json({ ok: true, ...result });
    }
  }

  return notFound();
}

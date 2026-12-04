import { afterEach, describe, expect, test } from 'bun:test';
import { api, ApiError } from './api';

const realFetch = globalThis.fetch;
type Seen = { url: string; init: RequestInit };
let seen: Seen[] = [];

function respond(status: number, body: unknown): void {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  seen = [];
  delete (globalThis as { localApiToken?: string }).localApiToken;
});

describe('api()', () => {
  test('GET sends the token, JSON type, and no CSRF header', async () => {
    (globalThis as { localApiToken?: string }).localApiToken = 'tok-123';
    respond(200, { ok: true });
    await api('/api/status');
    const headers = seen[0].init.headers as Record<string, string>;
    expect(headers['X-LazyBro-Token']).toBe('tok-123');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-LazyBro-CSRF']).toBeUndefined();
  });

  test('mutations add the CSRF header and a JSON body', async () => {
    (globalThis as { localApiToken?: string }).localApiToken = 'tok-123';
    respond(200, { ok: true });
    await api('/api/config', { method: 'POST', body: { label: 'Alex' } });
    const init = seen[0].init;
    expect((init.headers as Record<string, string>)['X-LazyBro-CSRF']).toBe('1');
    expect(init.body).toBe('{"label":"Alex"}');
  });

  test('server errors surface their message', async () => {
    respond(400, { error: 'Speed limit must be a whole number' });
    await expect(api('/api/config', { method: 'POST', body: {} })).rejects.toThrow(
      'Speed limit must be a whole number'
    );
  });

  test('a failed request becomes a friendly ApiError', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const error = await api('/api/status').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as Error).message).toContain("couldn’t reach its own local service");
  });
});

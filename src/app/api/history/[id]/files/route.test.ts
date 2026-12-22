import { afterAll, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';

process.env.NEXT_RUNTIME = 'nodejs';
mock.restore();

const realAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);

let authMode: 'read_only' | 'write' | 'none' = 'read_only';

mock.module('@/lib/auth', () => ({
  ...realAuth,
  resolvePermissionAuth: async () => {
    if (authMode === 'none') return { authorized: false, via: 'none' };
    if (authMode === 'read_only') {
      return {
        authorized: true,
        via: 'bearer',
        apiToken: { permissions: ['read_only'] },
      };
    }
    return { authorized: true, via: 'session' };
  },
}));

const { GET: listFiles } = await import('@/app/api/history/[id]/files/route');
const { GET: downloadFile } = await import(
  '@/app/api/history/[id]/files/download/route'
);

afterAll(async () => {
  mock.restore();
  const freshAuth = await import(
    `../../../../../lib/auth/index.ts?real=${Date.now()}`
  );
  mock.module('@/lib/auth', () => freshAuth);
});

function req(url: string): NextRequest {
  return new NextRequest(url);
}

describe('backup files routes auth', () => {
  test('read_only tokens get 403 on listing and download', async () => {
    authMode = 'read_only';
    const listing = await listFiles(req('http://127.0.0.1/api/history/h1/files'), {
      params: Promise.resolve({ id: 'h1' }),
    });
    expect(listing.status).toBe(403);
    const download = await downloadFile(
      req('http://127.0.0.1/api/history/h1/files/download?path=config.php'),
      { params: Promise.resolve({ id: 'h1' }) }
    );
    expect(download.status).toBe(403);
  });

  test('unauthenticated requests get 401 before touching data', async () => {
    authMode = 'none';
    const listing = await listFiles(req('http://127.0.0.1/api/history/h1/files'), {
      params: Promise.resolve({ id: 'h1' }),
    });
    expect(listing.status).toBe(401);
  });

  test('download requires at least one path', async () => {
    authMode = 'write';
    const download = await downloadFile(
      req('http://127.0.0.1/api/history/h1/files/download'),
      { params: Promise.resolve({ id: 'h1' }) }
    );
    expect(download.status).toBe(400);
    const body = await download.json();
    expect(body.error).toMatch(/path/i);
  });
});

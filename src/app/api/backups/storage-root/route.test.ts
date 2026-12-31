import { describe, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET } from './route';

describe('GET /api/backups/storage-root', () => {
  test('reports container info and the mounted-volume check for a path', async () => {
    const response = await GET(
      new NextRequest('http://localhost/api/backups/storage-root?path=/srv/data')
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      inContainer?: unknown;
      pathOnMountedVolume?: unknown;
    };
    expect(typeof body.inContainer).toBe('boolean');
    expect('pathOnMountedVolume' in body).toBe(true);
    expect(
      body.pathOnMountedVolume === null || typeof body.pathOnMountedVolume === 'boolean'
    ).toBe(true);
  });
});

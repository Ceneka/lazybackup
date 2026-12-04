import { describe, expect, test } from 'bun:test';
import { FAVICON_PNG, faviconResponse } from './favicon';

describe('favicon', () => {
  test('the embedded icon is a 64×64 PNG', () => {
    expect([...FAVICON_PNG.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(FAVICON_PNG.buffer, FAVICON_PNG.byteOffset, FAVICON_PNG.byteLength);
    expect(view.getUint32(16)).toBe(64);
    expect(view.getUint32(20)).toBe(64);
  });

  test('is served as an image that browsers may cache for a day', async () => {
    const res = faviconResponse();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
    expect((await res.arrayBuffer()).byteLength).toBe(FAVICON_PNG.byteLength);
  });
});

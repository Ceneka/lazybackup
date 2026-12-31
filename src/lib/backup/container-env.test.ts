import { describe, expect, test } from 'bun:test';
import { detectRunningInContainer, isPathOnMountedVolume } from './container-env';
import {
  CONTAINER_LOCAL_SOURCE_HINT,
  localSourceNotAccessibleMessage,
} from './container-env-text';

describe('detectRunningInContainer', () => {
  test('checks Docker and Podman marker files', async () => {
    expect(await detectRunningInContainer(async (p) => p === '/.dockerenv')).toBe(true);
    expect(await detectRunningInContainer(async (p) => p === '/run/.containerenv')).toBe(
      true
    );
    expect(await detectRunningInContainer(async () => false)).toBe(false);
  });
});

describe('isPathOnMountedVolume', () => {
  const stat = async (filePath: string) => {
    const devices: Record<string, bigint> = {
      '/': 1n,
      '/srv': 1n,
      '/srv/data': 2n,
      '/backups': 3n,
    };
    return devices[filePath] !== undefined ? { dev: devices[filePath] } : null;
  };

  test('compares the nearest existing parent with the container root device', async () => {
    expect(await isPathOnMountedVolume('/srv/data/sub/new', { stat })).toBe(true);
    expect(await isPathOnMountedVolume('/srv/other/new', { stat })).toBe(false);
    expect(await isPathOnMountedVolume('/backups/x', { stat })).toBe(true);
    expect(await isPathOnMountedVolume('/nope/x', { stat })).toBe(false);
  });

  test('returns null when the root device cannot be read', async () => {
    expect(await isPathOnMountedVolume('/srv/data', { stat: async () => null })).toBeNull();
  });
});

describe('container local source message', () => {
  test('keeps the old message outside containers and adds the shared hint inside', () => {
    expect(localSourceNotAccessibleMessage('/srv/data', false)).toBe(
      'Not accessible: /srv/data'
    );
    const inContainer = localSourceNotAccessibleMessage('/srv/data', true);
    expect(inContainer).toContain('Not accessible: /srv/data');
    expect(inContainer).toContain(CONTAINER_LOCAL_SOURCE_HINT);
    expect(inContainer).toContain('-v /srv/data:/source/data:ro');
  });
});

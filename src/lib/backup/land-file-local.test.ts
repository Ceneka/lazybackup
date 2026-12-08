import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { prepareDirectLocalArtifact } from './land-file';

const tmpDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-direct-land-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('prepareDirectLocalArtifact', () => {
  test('streams into a partial file inside the destination and renames on commit', async () => {
    const dir = await tempDir();
    const landing = await prepareDirectLocalArtifact({
      localDestination: dir,
      archiveName: 'data.tar.gz',
    });

    // Same filesystem as the final name: the rename is atomic, never a copy.
    expect(path.dirname(landing.outputPath)).toBe(dir);
    expect(path.basename(landing.outputPath)).toMatch(/^\.data\.tar\.gz\..+\.partial$/);

    const bytes = Buffer.from('archive-bytes');
    await fs.writeFile(landing.outputPath, bytes);
    const landed = await landing.commit();

    expect(landed.artifactPath).toBe(path.join(dir, 'data.tar.gz'));
    expect(landed.usedMethod).toBe('file-local');
    expect(landed.artifactSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(landed.stdout).toContain('Local path:');
    expect(landed.stdout).toContain(`${bytes.length} bytes`);
    expect(await fs.readFile(landed.artifactPath)).toEqual(bytes);
    expect(await fs.readdir(dir)).toEqual(['data.tar.gz']);
  });

  test('discard removes the partial file after a failed stream', async () => {
    const dir = await tempDir();
    const landing = await prepareDirectLocalArtifact({
      localDestination: dir,
      archiveName: 'data.tar.gz',
    });

    await fs.writeFile(landing.outputPath, 'half-written');
    await landing.discard();

    expect(await fs.readdir(dir)).toEqual([]);
    // Discard stays a no-op after a successful commit.
    await fs.writeFile(landing.outputPath, 'complete');
    await landing.commit();
    await landing.discard();
    expect(await fs.readdir(dir)).toEqual(['data.tar.gz']);
  });

  test('commit fails (and leaves nothing to land) when the partial file is gone', async () => {
    const dir = await tempDir();
    const landing = await prepareDirectLocalArtifact({
      localDestination: dir,
      archiveName: 'data.tar.gz',
    });

    await expect(landing.commit()).rejects.toThrow(/ENOENT/);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

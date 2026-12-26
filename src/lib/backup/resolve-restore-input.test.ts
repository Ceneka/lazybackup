import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { landChunkedArtifact } from '@/lib/dedup/land';
import { chunkManifestName } from '@/lib/dedup/manifest';
import { createLocalChunkStore } from '@/lib/dedup/store';
import { openRestoreInput } from './restore-input';

process.env.NEXT_RUNTIME = 'nodejs';
const { resolveRestoreArtifactInput } = await import('./index');

let root: string;
let manifestPath: string;
let manifestSha256: string;
const prevStaging = process.env.DEDUP_ARCHIVE_STAGING;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-resolve-input-'));
  const baseDir = path.join(root, 'dest');
  const gz = path.join(root, 'app.sql.gz');
  await fs.writeFile(
    gz,
    gzipSync(Buffer.from(Array.from({ length: 30_000 }, (_, i) => `row ${i} ${i * 31}\n`).join('')))
  );
  const landed = await landChunkedArtifact({
    localFilePath: gz,
    archiveName: 'app.sql.gz',
    store: createLocalChunkStore({ baseDir }),
    manifestRelPath: chunkManifestName('app.sql.gz'),
    encryption: null,
    packTargetBytes: 128 * 1024,
  });
  manifestSha256 = landed.manifestSha256;
  manifestPath = path.join(baseDir, chunkManifestName('app.sql.gz'));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  if (prevStaging === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
  else process.env.DEDUP_ARCHIVE_STAGING = prevStaging;
});

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

describe('resolveRestoreArtifactInput (deduplicated, local store)', () => {
  test('stream and stage give the same bytes; stream leaves no temp archive', async () => {
    process.env.DEDUP_ARCHIVE_STAGING = 'stream';
    const streamed = await resolveRestoreArtifactInput({
      artifactPath: manifestPath,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: manifestSha256,
    });
    process.env.DEDUP_ARCHIVE_STAGING = 'stage';
    const staged = await resolveRestoreArtifactInput({
      artifactPath: manifestPath,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: manifestSha256,
    });
    try {
      expect(streamed.input.kind).toBe('stream');
      expect(streamed.tempDir).toBeNull();
      expect(streamed.modeLog).toContain('Deduplicated restore: streaming the archive from the chunk store');
      expect(staged.input.kind).toBe('file');
      expect(staged.modeLog).toContain('Deduplicated restore: staging the archive in');
      const stagedBytes = await readAll(openRestoreInput(staged.input));
      const pass1 = await readAll(openRestoreInput(streamed.input));
      const pass2 = await readAll(openRestoreInput(streamed.input));
      expect(pass1.equals(stagedBytes)).toBe(true);
      expect(pass2.equals(stagedBytes)).toBe(true);
      if (streamed.input.kind === 'stream') {
        expect(streamed.input.size).toBe(stagedBytes.length);
        expect(streamed.input.label).toBe('app.sql.gz');
        expect(streamed.input.rawSize).toBeGreaterThan(stagedBytes.length);
      }
    } finally {
      await streamed.dispose();
      await staged.dispose();
    }
    expect(await fs.stat(staged.tempDir!).catch(() => null)).toBeNull();
  });

  test('a manifest sha mismatch fails at planning with a restore error', async () => {
    process.env.DEDUP_ARCHIVE_STAGING = 'stream';
    const error = await resolveRestoreArtifactInput({
      artifactPath: manifestPath,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: '0'.repeat(64),
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('artifact-changed');
  });
});

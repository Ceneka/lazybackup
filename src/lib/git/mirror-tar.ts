import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';
import {
  createArtifactInspector,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { streamCommandOutputToFile } from '@/lib/ssh/stream-command';

const execFileAsync = promisify(execFile);

let sortNameSupport: Promise<boolean> | null = null;

/**
 * GNU tar supports `--sort=name` (deterministic member order, good for dedup);
 * BusyBox tar in the Alpine image does not, so detect once and fall back.
 */
export function tarSupportsSortByName(): Promise<boolean> {
  sortNameSupport ??= execFileAsync('tar', ['--sort=name', '--version'], {
    timeout: 5_000,
  })
    .then(() => true)
    .catch(() => false);
  return sortNameSupport;
}

/**
 * Pack a bare mirror into `<outputPath>` with `mirror.git/` as the archive
 * root. The tar stream goes through Node so it is hashed and self-tested while
 * it is written (single pass); a bad archive rejects with
 * `Archive self-test failed: …`.
 */
export async function packGitMirrorTar(options: {
  mirrorDir: string;
  outputPath: string;
  archiveName: string;
  signal?: AbortSignal;
}): Promise<ArtifactInspection> {
  const extra = (await tarSupportsSortByName()) ? ['--sort=name'] : [];
  const inspector = createArtifactInspector(options.archiveName);
  await streamCommandOutputToFile({
    argv: [
      'tar',
      ...extra,
      '-czf',
      '-',
      '-C',
      path.dirname(options.mirrorDir),
      path.basename(options.mirrorDir),
    ],
    outputPath: options.outputPath,
    signal: options.signal,
    outputTransform: inspector,
    label: 'Git mirror pack',
  });
  return inspector.result();
}

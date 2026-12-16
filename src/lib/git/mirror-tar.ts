import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';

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
 * root. Kept isolated so tar invocation changes stay in one small helper.
 */
export async function packGitMirrorTar(options: {
  mirrorDir: string;
  outputPath: string;
  signal?: AbortSignal;
}): Promise<void> {
  const args = [
    '-czf',
    options.outputPath,
    '-C',
    path.dirname(options.mirrorDir),
    path.basename(options.mirrorDir),
  ];
  const extra = (await tarSupportsSortByName()) ? ['--sort=name'] : [];
  try {
    await execFileAsync('tar', [...extra, ...args], {
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

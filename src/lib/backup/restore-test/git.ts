/**
 * Git mirror restore test: unpack the bare mirror archive into a temporary
 * directory, run `git fsck --full` and count refs. The caller's GIT_DIR /
 * GIT_WORK_TREE environment never leaks into git (`withoutRepoGitEnv`).
 */
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type { RestoreArtifactInput } from '../restore-input';
import { extractTarGzArchive } from '../tar-extract';
import { restorePathStreamLocal } from '../path-stream-restore';
import { withoutRepoGitEnv } from '@/lib/git/ssh-env';
import { RestoreTestUnavailableError } from './types';
import {
  checkTempSpace,
  estimateExtractionNeedBytes,
  scanArchiveInput,
  walkTreeStats,
} from './archive';

const execFileAsync = promisify(execFile);

export type GitRestoreTestResult = {
  refs: number;
  fsck: string;
  files: number;
  bytes: number;
  note: string;
};

export async function testGitRestoreArtifact(options: {
  input: RestoreArtifactInput;
  tempParentDir?: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Test seam: injected git runner. */
  runGit?: (
    argv: string[],
    options: { env: NodeJS.ProcessEnv; signal?: AbortSignal }
  ) => Promise<{ stdout: string; stderr: string; code: number }>;
}): Promise<GitRestoreTestResult> {
  const log = options.log ?? (() => {});
  const { input, signal } = options;
  signal?.throwIfAborted();
  const rawBytes = input.kind === 'stream' ? input.rawSize : null;
  const compressedBytes =
    input.kind === 'file' ? (await fs.stat(input.path).catch(() => null))?.size ?? null : null;
  const need = estimateExtractionNeedBytes({ rawBytes, compressedBytes });
  const space = await checkTempSpace(need, options.tempParentDir ?? os.tmpdir());
  if (!space.enough) {
    throw new RestoreTestUnavailableError(
      `Not enough free temp space to unpack the Git mirror: need about ${need} bytes, ${space.path} has ${space.freeBytes ?? 'unknown'} free.`,
      { reason: 'insufficient-temp-space' }
    );
  }

  const tempDir = await fs.mkdtemp(
    path.join(options.tempParentDir ?? os.tmpdir(), 'lazybackup-restore-test-git-')
  );
  let extractedTempDir: string | null = null;
  try {
    const scan = await scanArchiveInput(input, signal);
    log(
      `Git mirror archive: ${scan.regularFiles} file(s), ${scan.fileBytes} byte(s)`
    );
    signal?.throwIfAborted();
    let treePath: string;
    if (input.kind === 'file') {
      const extracted = await extractTarGzArchive(input.path, signal);
      treePath = extracted.treePath;
      extractedTempDir = extracted.tempDir;
    } else {
      const target = path.join(tempDir, 'tree');
      await restorePathStreamLocal({ input, scan, target, signal });
      treePath = target;
    }
    const stats = await walkTreeStats(treePath);
    if (stats.files !== scan.regularFiles + scan.hardlinkMembers || stats.bytes !== scan.extractedFileBytes) {
      throw new Error(
        `Git mirror extraction mismatch: archive listed ${scan.regularFiles + scan.hardlinkMembers} file(s) and ${scan.extractedFileBytes} byte(s), extracted ${stats.files} file(s) and ${stats.bytes} byte(s)`
      );
    }
    const nestedMirror = path.join(treePath, 'mirror.git');
    const nestedStat = await fs.stat(nestedMirror).catch(() => null);
    const gitDir = nestedStat?.isDirectory() ? nestedMirror : treePath;
    const env: NodeJS.ProcessEnv = {
      ...withoutRepoGitEnv(process.env),
      GIT_TERMINAL_PROMPT: '0',
    };
    const runGit =
      options.runGit ??
      (async (argv, runOptions) => {
        try {
          const result = await execFileAsync('git', argv, {
            env: runOptions.env,
            maxBuffer: 16 * 1024 * 1024,
            ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          });
          return { stdout: String(result.stdout), stderr: String(result.stderr), code: 0 };
        } catch (error) {
          const e = error as { stdout?: string; stderr?: string; code?: number; message?: string };
          return {
            stdout: String(e.stdout ?? ''),
            stderr: String(e.stderr ?? e.message ?? 'git failed'),
            code: typeof e.code === 'number' ? e.code : 1,
          };
        }
      });
    signal?.throwIfAborted();
    log('Running git fsck --full on the extracted mirror…');
    const fsck = await runGit(['--git-dir', gitDir, 'fsck', '--full', '--no-progress'], {
      env,
      signal,
    });
    if (fsck.code !== 0) {
      throw new Error(
        `git fsck failed on the restore-test mirror: ${(fsck.stderr || fsck.stdout).trim().split('\n')[0] ?? `exit ${fsck.code}`}`
      );
    }
    signal?.throwIfAborted();
    const refsResult = await runGit(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)'], {
      env,
      signal,
    });
    if (refsResult.code !== 0) {
      throw new Error(
        `Could not list Git refs in the restore-test mirror: ${(refsResult.stderr || refsResult.stdout).trim()}`
      );
    }
    const refs = refsResult.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
    log(`Git fsck passed; ${refs} ref(s).`);
    return {
      refs,
      fsck: 'ok',
      files: stats.files,
      bytes: stats.bytes,
      note: `Extracted Git mirror and ran git fsck: ${refs} ref${refs === 1 ? '' : 's'}, OK`,
    };
  } finally {
    if (extractedTempDir) {
      await fs.rm(extractedTempDir, { recursive: true, force: true }).catch(() => {});
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Git mirror dedup benchmark (standalone, not part of the test suite).
 *
 * Measures how many NEW chunk bytes FastCDC produces on the raw tar stream for
 * consecutive backups of an advancing Git remote, comparing:
 *   fresh-clone   clone --mirror from scratch every run (old behavior)
 *   fetch         persistent mirror + `remote update --prune`, gc.auto=0
 *   gc-auto       fetch + normal `git gc --auto` (default thresholds)
 *   gc-forced     fetch + forced `git gc` every run
 *   geometric     fetch + `git repack --geometric=2 -d` every run
 *
 * Usage:
 *   bun run scripts/bench-git-mirror-dedup.ts [repoPath ...]
 */
import { execFile } from 'child_process';
import { withoutRepoGitEnv } from '../src/lib/git/ssh-env';
import { createReadStream, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { chunkStream } from '../src/lib/dedup/chunker';
import { plainChunkId } from '../src/lib/dedup/chunk-id';
import { tarSupportsSortByName } from '../src/lib/git/mirror-tar';

const execFileAsync = promisify(execFile);

const STEPS = 10;
const COMMITS_PER_STEP = 20;

async function run(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, args, {
    maxBuffer: 64 * 1024 * 1024,
    // Never inherit GIT_DIR & co. from a calling git hook.
    env: withoutRepoGitEnv(process.env),
    ...options,
  });
  return { stdout: stdout || '', stderr: stderr || '' };
}

async function git(args: string[]): Promise<string> {
  return (await run('git', args)).stdout.trim();
}

type StepRef = { sha: string };

async function prepareUpstream(
  sourceRepo: string,
  baseDir: string
): Promise<{ upstreamUrl: string; steps: StepRef[] }> {
  const source = path.resolve(sourceRepo);
  const upstreamDir = path.join(baseDir, 'upstream.git');
  await run('git', ['clone', '--bare', '--quiet', '--no-hardlinks', source, upstreamDir]);
  await git(['--git-dir', upstreamDir, 'config', 'gc.auto', '0']);

  const lines = (
    await git(['-C', source, 'rev-list', '--first-parent', '--reverse', 'HEAD'])
  )
    .split('\n')
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error(`Repository ${sourceRepo} needs at least two commits on its first-parent history`);
  }

  let commitsPerStep: number;
  let startIndex: number;
  if (lines.length >= STEPS * COMMITS_PER_STEP + 1) {
    commitsPerStep = COMMITS_PER_STEP;
    startIndex = lines.length - 1 - STEPS * COMMITS_PER_STEP;
  } else {
    commitsPerStep = Math.max(1, Math.floor((lines.length - 1) / STEPS));
    startIndex = lines.length - 1 - commitsPerStep * STEPS;
  }
  const steps: StepRef[] = [];
  for (let i = 0; i <= STEPS; i += 1) {
    const sha = lines[Math.min(lines.length - 1, startIndex + i * commitsPerStep)];
    steps.push({ sha });
  }

  await git(['--git-dir', upstreamDir, 'symbolic-ref', 'HEAD', 'refs/heads/bench']);
  await git(['--git-dir', upstreamDir, 'update-ref', 'refs/heads/bench', steps[0].sha]);
  const refs = (
    await git(['--git-dir', upstreamDir, 'for-each-ref', '--format=%(refname)'])
  )
    .split('\n')
    .filter(Boolean);
  for (const ref of refs) {
    if (ref !== 'refs/heads/bench') {
      await git(['--git-dir', upstreamDir, 'update-ref', '-d', ref]);
    }
  }
  const upstreamUrl = `file://${upstreamDir}`;
  return { upstreamUrl, steps };
}

async function measureChunks(
  tarPath: string,
  seen: Set<string>
): Promise<{ tarBytes: number; newBytes: number }> {
  const stat = await fs.stat(tarPath);
  let newBytes = 0;
  for await (const chunk of chunkStream(createReadStream(tarPath))) {
    const id = plainChunkId(chunk);
    if (!seen.has(id)) {
      seen.add(id);
      newBytes += chunk.length;
    }
  }
  return { tarBytes: stat.size, newBytes };
}

type RunResult = {
  tarBytes: number;
  newBytes: number;
  gitMs: number;
  maintenanceMs: number;
  tarMs: number;
};

type Mode = 'fresh' | 'fetch' | 'gc-auto' | 'gc-forced' | 'geometric';

const MODE_LABELS: Record<Mode, string> = {
  fresh: 'a fresh clone',
  fetch: 'b persistent fetch',
  'gc-auto': 'c fetch + gc --auto',
  'gc-forced': 'c fetch + forced gc',
  geometric: 'd fetch + geometric',
};

async function runScenario(options: {
  mode: Mode;
  baseDir: string;
  upstreamUrl: string;
  steps: StepRef[];
  sortArgs: string[];
}): Promise<RunResult[]> {
  const { mode, baseDir, upstreamUrl, steps, sortArgs } = options;
  const workDir = await fs.mkdtemp(path.join(baseDir, `scenario-${mode}-`));
  const mirrorDir = path.join(workDir, 'mirror.git');
  const tarPath = path.join(workDir, 'mirror.tar');
  const seen = new Set<string>();
  const results: RunResult[] = [];

  try {
    for (let i = 0; i < steps.length; i += 1) {
      await git(['--git-dir', path.join(baseDir, 'upstream.git'), 'update-ref', 'refs/heads/bench', steps[i].sha]);
      let gitMs = 0;
      let maintenanceMs = 0;

      if (mode === 'fresh') {
        await fs.rm(mirrorDir, { recursive: true, force: true });
        const started = performance.now();
        await run('git', ['clone', '--mirror', '--quiet', upstreamUrl, mirrorDir]);
        gitMs = performance.now() - started;
      } else if (i === 0) {
        const started = performance.now();
        await run('git', ['clone', '--mirror', '--quiet', upstreamUrl, mirrorDir]);
        if (mode !== 'gc-auto') {
          await git(['--git-dir', mirrorDir, 'config', 'gc.auto', '0']);
        }
        gitMs = performance.now() - started;
      } else {
        const fetchStarted = performance.now();
        await run('git', ['--git-dir', mirrorDir, 'remote', 'update', '--prune']);
        gitMs = performance.now() - fetchStarted;

        const maintenanceStarted = performance.now();
        if (mode === 'gc-auto') {
          await run('git', ['--git-dir', mirrorDir, 'gc', '--auto', '--quiet']);
        } else if (mode === 'gc-forced') {
          await run('git', ['--git-dir', mirrorDir, 'gc', '--quiet']);
        } else if (mode === 'geometric') {
          await run('git', ['--git-dir', mirrorDir, 'repack', '--geometric=2', '-d', '--quiet']);
        }
        maintenanceMs = performance.now() - maintenanceStarted;
      }

      const tarStarted = performance.now();
      await run('tar', [
        ...sortArgs,
        '-cf',
        tarPath,
        '-C',
        workDir,
        'mirror.git',
      ]);
      const tarMs = performance.now() - tarStarted;
      const { tarBytes, newBytes } = await measureChunks(tarPath, seen);
      results.push({ tarBytes, newBytes, gitMs, maintenanceMs, tarMs });
      if (process.env.BENCH_VERBOSE) {
        console.log(
          `  [${mode}] run ${i}: tar=${mib(tarBytes)}MiB new=${mib(newBytes)}MiB git=${ms(gitMs)} maint=${ms(maintenanceMs)}`
        );
      }
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }

  return results;
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function ms(value: number): string {
  return `${value.toFixed(0)}ms`;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function summarize(mode: Mode, runs: RunResult[]) {
  const incremental = runs.slice(1);
  const totalLogical = runs.reduce((sum, run) => sum + run.tarBytes, 0);
  const totalNew = runs.reduce((sum, run) => sum + run.newBytes, 0);
  return {
    mode,
    label: MODE_LABELS[mode],
    finalTarBytes: runs[runs.length - 1]?.tarBytes ?? 0,
    newAvgBytes: mean(incremental.map((run) => run.newBytes)),
    newMaxBytes: Math.max(...incremental.map((run) => run.newBytes)),
    totalNewBytes: totalNew,
    dedupRatio: totalLogical > 0 ? 1 - totalNew / totalLogical : 0,
    gitAvgMs: mean(runs.map((run) => run.gitMs)),
    maintenanceAvgMs: mean(runs.map((run) => run.maintenanceMs)),
    firstRunGitMs: runs[0]?.gitMs ?? 0,
    incrementalGitAvgMs: mean(incremental.map((run) => run.gitMs)),
  };
}

async function benchmarkRepo(repoPath: string): Promise<void> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-git-bench-'));
  try {
    const { upstreamUrl, steps } = await prepareUpstream(repoPath, baseDir);
    const sortArgs = (await tarSupportsSortByName()) ? ['--sort=name'] : [];
    console.log(`\n=== ${repoPath} ===`);
    console.log(
      `upstream: ${steps.length - 1} steps (range ${steps[0].sha.slice(0, 8)}..${steps[steps.length - 1].sha.slice(0, 8)}), tar sort: ${sortArgs.length ? '--sort=name' : 'none'}`
    );
    const modes: Mode[] = ['fresh', 'fetch', 'gc-auto', 'gc-forced', 'geometric'];
    const rows = [];
    for (const mode of modes) {
      const runs = await runScenario({ mode, baseDir, upstreamUrl, steps, sortArgs });
      rows.push(summarize(mode, runs));
    }
    console.log(
      'new avg/max = incremental runs (after the initial clone); dedup acum = 1 - (new chunks / tar bytes) over all 11 runs; stored = total new chunk bytes'
    );
    console.log(
      [
        'scenario'.padEnd(24),
        'tar final'.padStart(10),
        'new avg'.padStart(9),
        'new max'.padStart(9),
        'stored'.padStart(9),
        'dedup acum'.padStart(10),
        'git avg'.padStart(9),
        'maint avg'.padStart(10),
        'first git'.padStart(9),
        'incr git'.padStart(9),
      ].join(' | ')
    );
    for (const row of rows) {
      console.log(
        [
          row.label.padEnd(24),
          `${mib(row.finalTarBytes)}MiB`.padStart(10),
          `${mib(row.newAvgBytes)}MiB`.padStart(9),
          `${mib(row.newMaxBytes)}MiB`.padStart(9),
          `${mib(row.totalNewBytes)}MiB`.padStart(9),
          `${(row.dedupRatio * 100).toFixed(1)}%`.padStart(10),
          ms(row.gitAvgMs).padStart(9),
          ms(row.maintenanceAvgMs).padStart(10),
          ms(row.firstRunGitMs).padStart(9),
          ms(row.incrementalGitAvgMs).padStart(9),
        ].join(' | ')
      );
    }
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
}

const repos = process.argv.slice(2);
if (repos.length === 0) repos.push('/home/cnk/L/lazybackup');
for (const repo of repos) {
  await benchmarkRepo(repo);
}

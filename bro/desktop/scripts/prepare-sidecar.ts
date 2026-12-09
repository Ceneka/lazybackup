// Compiles the LazyBro agent into the sidecar binary Tauri bundles (externalBin).
//
//   bun run scripts/prepare-sidecar.ts                    # host triple
//   bun run scripts/prepare-sidecar.ts --target <triple>  # e.g. x86_64-pc-windows-msvc
//
// Output: src-tauri/binaries/lazybro-<rust target triple>[.exe]
// The agent is built WITHOUT --windows-hide-console: Tauri spawns it with
// CREATE_NO_WINDOW and needs its stdout for the LAZYBRO_DESKTOP protocol line.

import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const desktopDir = path.resolve(import.meta.dir, '..');
const broDir = path.resolve(desktopDir, '..');
const entry = path.join(broDir, 'src', 'main.ts');
const binariesDir = path.join(desktopDir, 'src-tauri', 'binaries');

const BUN_TARGETS: Record<string, string> = {
  'x86_64-pc-windows-msvc': 'bun-windows-x64',
  'x86_64-apple-darwin': 'bun-darwin-x64',
  'aarch64-apple-darwin': 'bun-darwin-arm64',
  'x86_64-unknown-linux-gnu': 'bun-linux-x64',
  'aarch64-unknown-linux-gnu': 'bun-linux-arm64',
};

function fail(message: string): never {
  console.error(`prepare-sidecar: ${message}`);
  process.exit(1);
}

function parseTargetArg(argv: string[]): string | null {
  const index = argv.indexOf('--target');
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) fail('--target needs a Rust target triple');
  return value;
}

function hostTriple(): string {
  const proc = Bun.spawnSync(['rustc', '-vV'], { stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) {
    fail('could not run `rustc -vV` to find the host triple (install Rust, or pass --target)');
  }
  const line = new TextDecoder()
    .decode(proc.stdout)
    .split('\n')
    .find((l) => l.startsWith('host:'));
  const triple = line?.slice('host:'.length).trim();
  if (!triple) fail('`rustc -vV` printed no host line');
  return triple;
}

const triple = parseTargetArg(process.argv.slice(2)) ?? hostTriple();
const bunTarget = BUN_TARGETS[triple];
if (!bunTarget) {
  fail(`unsupported target "${triple}". Supported: ${Object.keys(BUN_TARGETS).join(', ')}`);
}

// Fresh checkouts have no bro/node_modules; the agent imports its deps at build time.
if (!existsSync(path.join(broDir, 'node_modules'))) {
  console.log('prepare-sidecar: bro/node_modules missing, running bun install in bro/');
  const install = Bun.spawnSync(['bun', 'install'], {
    cwd: broDir,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (install.exitCode !== 0) fail('bun install in bro/ failed');
}

const exe = triple.includes('windows') ? '.exe' : '';
const outfile = path.join(binariesDir, `lazybro-${triple}${exe}`);
mkdirSync(binariesDir, { recursive: true });

console.log(`prepare-sidecar: compiling ${entry}`);
console.log(`prepare-sidecar: target ${triple} (${bunTarget}) -> ${outfile}`);

const build = Bun.spawnSync(
  [
    process.execPath,
    'build',
    '--compile',
    `--target=${bunTarget}`,
    `--outfile=${outfile}`,
    entry,
  ],
  { cwd: broDir, stdout: 'inherit', stderr: 'inherit' }
);
if (build.exitCode !== 0) fail(`bun build --compile exited with ${build.exitCode}`);

console.log(`prepare-sidecar: done ${outfile}`);

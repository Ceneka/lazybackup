// Compiles the LazyBro agent into the sidecar binary Tauri bundles (externalBin).
//
//   bun run scripts/prepare-sidecar.ts                    # host triple
//   bun run scripts/prepare-sidecar.ts --target <triple>  # must be this host's
//
// The agent is built with Bun AOT + trim (see ../scripts/compile.ts). AOT cannot
// cross-compile, so the requested triple must match this machine; use a native
// runner per platform. `--no-aot` is a development escape hatch for a JIT
// cross-build and is never used by releases.
//
// Output: src-tauri/binaries/lazybro-<rust target triple>[.exe]
// The agent is built WITHOUT --windows-hide-console: Tauri spawns it with
// CREATE_NO_WINDOW and needs its stdout for the LAZYBRO_DESKTOP protocol line.

import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  compileLazyBro,
  hostBunTarget,
  TAURI_BUN_TARGETS,
} from '../../scripts/compile';

const desktopDir = path.resolve(import.meta.dir, '..');
const broDir = path.resolve(desktopDir, '..');
const entry = path.join(broDir, 'src', 'main.ts');
const binariesDir = path.join(desktopDir, 'src-tauri', 'binaries');

function fail(message: string): never {
  console.error(`prepare-sidecar: ${message}`);
  process.exit(1);
}

type Args = { target: string | null; noAot: boolean };

function parseArgs(argv: string[]): Args {
  let target: string | null = null;
  let noAot = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--target' || arg.startsWith('--target=')) {
      const value = arg.includes('=') ? arg.slice('--target='.length) : argv[++i];
      if (!value || value.startsWith('--')) fail('--target needs a Rust target triple');
      target = value;
    } else if (arg === '--no-aot') {
      noAot = true;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return { target, noAot };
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

const args = parseArgs(process.argv.slice(2));
const triple = args.target ?? hostTriple();
const bunTarget = TAURI_BUN_TARGETS[triple];
if (!bunTarget) {
  fail(`unsupported target "${triple}". Supported: ${Object.keys(TAURI_BUN_TARGETS).join(', ')}`);
}
const hostTarget = hostBunTarget();
if (bunTarget !== hostTarget && !args.noAot) {
  fail(
    `AOT builds cannot cross-compile: target "${triple}" (${bunTarget}) does not match this host (${
      hostTarget ?? `${process.platform}-${process.arch} (unsupported)`
    }). Build on a native runner, or pass --no-aot for a development JIT build.`
  );
}

// Fresh checkouts have no bro/node_modules; the agent imports its deps at build time.
if (!existsSync(path.join(broDir, 'node_modules'))) {
  console.log('prepare-sidecar: bro/node_modules missing, running bun install in bro/');
  const install = Bun.spawnSync([process.execPath, 'install'], {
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

try {
  await compileLazyBro({
    entry,
    cwd: broDir,
    target: bunTarget,
    outfile,
    aot: !args.noAot,
    // Never --windows-hide-console: Tauri needs the sidecar's stdout protocol line.
    hideWindowsConsole: false,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

console.log(`prepare-sidecar: done ${outfile}`);

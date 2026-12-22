// Builds the LazyBro command-line binaries with Bun's AOT compiler + --trim.
//
//   bun run scripts/build.ts                 # this host's target
//   bun run scripts/build.ts --target linux-arm64
//
// AOT cannot cross-compile, so a non-host target fails unless --no-aot is passed
// (a larger JIT binary, only for development; releases never pass it).

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  compileLazyBro,
  distDir,
  findLazyBroTarget,
  hostBunTarget,
  LAZYBRO_TARGETS,
  type LazyBroTarget,
} from './compile';

type Args = { target: string | null; noAot: boolean };

function parseArgs(argv: string[]): Args {
  let target: string | null = null;
  let noAot = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--no-aot') {
      noAot = true;
    } else if (arg === '--target' || arg.startsWith('--target=')) {
      const value = arg.includes('=') ? arg.slice('--target='.length) : argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('--target needs a LazyBro target (linux-x64, linux-arm64, darwin-arm64, darwin-x64, windows-x64)');
      }
      target = value;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: bun run scripts/build.ts [--target <target>] [--no-aot]\n' +
          `Targets: ${LAZYBRO_TARGETS.map((t) => t.id).join(', ')}\n` +
          'Default: this host target. --no-aot is a development escape hatch for cross-compiling.'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { target, noAot };
}

function hostTarget(): LazyBroTarget {
  const bunTarget = hostBunTarget();
  const found = LAZYBRO_TARGETS.find((t) => t.bunTarget === bunTarget);
  if (!found) {
    throw new Error(
      `Unsupported host ${process.platform}-${process.arch}. Supported targets: ${LAZYBRO_TARGETS.map((t) => t.id).join(', ')}`
    );
  }
  return found;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = hostTarget();
  const target = args.target ? findLazyBroTarget(args.target) : host;
  if (!target) {
    throw new Error(
      `Unsupported target "${args.target}". Supported: ${LAZYBRO_TARGETS.map((t) => t.id).join(', ')}`
    );
  }
  if (target.bunTarget !== host.bunTarget && !args.noAot) {
    throw new Error(
      `AOT builds cannot cross-compile: ${target.id} must be built on a native ${target.id} runner (this host is ${host.id}). ` +
        'Pass --no-aot only for a development JIT build; releases never use it.'
    );
  }

  const outDir = distDir(import.meta.dir);
  mkdirSync(outDir, { recursive: true });
  const entry = path.join(import.meta.dir, '..', 'src', 'main.ts');
  const outfile = path.join(outDir, target.file);

  await compileLazyBro({
    entry,
    cwd: path.join(import.meta.dir, '..'),
    target: target.bunTarget,
    outfile,
    aot: !args.noAot,
    // No console window: the UI, Quit and the log file are the only ways in.
    // Only the CLI .exe gets this; the Tauri sidecar needs stdout for its protocol.
    hideWindowsConsole: target.bunTarget === 'bun-windows-x64',
  });

  console.log(`Done. Binary in ${outDir}`);
}

try {
  await main();
} catch (error) {
  console.error(`build: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

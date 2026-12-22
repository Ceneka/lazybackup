// Shared Bun AOT compilation command for LazyBro (CLI binaries and Tauri sidecar).
//
//   bun compile --trim <entry> --outfile <out>   (== bun build --compile --aot --trim)
//
// AOT cannot cross-compile: a target must match the host running the build.
// `--no-aot` keeps the old JIT cross-compile path for development only; release
// builds never use it. Bun itself is taken from process.execPath so the build
// always runs with the Bun that invoked the script.

import path from 'node:path';

export const MIN_BUN_VERSION = '1.5.0';

export type LazyBroTargetId =
  | 'linux-x64'
  | 'linux-arm64'
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'windows-x64';

export type LazyBroTarget = {
  id: LazyBroTargetId;
  bunTarget: string;
  /** File name under bro/dist (kept stable: landing/releases link to it). */
  file: string;
};

/** Every published LazyBro target and its stable output name. */
export const LAZYBRO_TARGETS: readonly LazyBroTarget[] = [
  { id: 'linux-x64', bunTarget: 'bun-linux-x64', file: 'lazybro-linux-x64' },
  { id: 'linux-arm64', bunTarget: 'bun-linux-arm64', file: 'lazybro-linux-arm64' },
  { id: 'darwin-arm64', bunTarget: 'bun-darwin-arm64', file: 'lazybro-darwin-arm64' },
  { id: 'darwin-x64', bunTarget: 'bun-darwin-x64', file: 'lazybro-darwin-x64' },
  { id: 'windows-x64', bunTarget: 'bun-windows-x64', file: 'lazybro-windows-x64.exe' },
];

/** Supported Rust target triples (Tauri externalBin names) → Bun target. */
export const TAURI_BUN_TARGETS: Record<string, string> = {
  'x86_64-pc-windows-msvc': 'bun-windows-x64',
  'x86_64-apple-darwin': 'bun-darwin-x64',
  'aarch64-apple-darwin': 'bun-darwin-arm64',
  'x86_64-unknown-linux-gnu': 'bun-linux-x64',
  'aarch64-unknown-linux-gnu': 'bun-linux-arm64',
};

/** Bun target for this host, or null when this host is not a supported target. */
export function hostBunTarget(
  platform: string = process.platform,
  arch: string = process.arch
): string | null {
  const key = `${platform}-${arch}`;
  switch (key) {
    case 'linux-x64':
      return 'bun-linux-x64';
    case 'linux-arm64':
      return 'bun-linux-arm64';
    case 'darwin-x64':
      return 'bun-darwin-x64';
    case 'darwin-arm64':
      return 'bun-darwin-arm64';
    case 'win32-x64':
      return 'bun-windows-x64';
    default:
      return null;
  }
}

/** Resolves --target values: short id (linux-x64), Bun target (bun-linux-x64) or file name. */
export function findLazyBroTarget(raw: string): LazyBroTarget | null {
  const value = raw.trim();
  return (
    LAZYBRO_TARGETS.find(
      (target) =>
        target.id === value ||
        target.bunTarget === value ||
        target.file === value
    ) ?? null
  );
}

/** Fail with a clear message when the running Bun is older than the AOT compiler requirement. */
export function assertAotBun(version: string | undefined = process.versions.bun): void {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? '');
  if (!match) {
    throw new Error(
      `LazyBro AOT builds need Bun >= ${MIN_BUN_VERSION}; run this with Bun (found ${
        version ? `Bun ${version}` : 'no Bun version'
      }).`
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const ok = major > 1 || (major === 1 && minor >= 5);
  if (!ok) {
    throw new Error(
      `LazyBro AOT builds need Bun >= ${MIN_BUN_VERSION}; this is Bun ${version}. Install Bun ${MIN_BUN_VERSION} or newer.`
    );
  }
}

export type CompileLazyBroOptions = {
  /** Path of bro/src/main.ts. */
  entry: string;
  /** Bun target, e.g. bun-linux-x64. */
  target: string;
  /** Destination binary path. */
  outfile: string;
  /** Working directory for the compiler (usually bro/). */
  cwd?: string;
  /** AOT + trim (default true). --no-aot keeps the JIT compiler for dev cross-builds. */
  aot?: boolean;
  /**
   * Add --windows-hide-console. Only for the CLI .exe: the Tauri sidecar must
   * keep its console-less stdout pipe for the desktop protocol line (Tauri
   * spawns it with CREATE_NO_WINDOW).
   */
  hideWindowsConsole?: boolean;
};

/** Run the shared LazyBro compile command with process.execPath as Bun. */
export async function compileLazyBro(options: CompileLazyBroOptions): Promise<void> {
  assertAotBun();
  const target = options.target.replace(/^bun-/, '');
  const bunTarget = `bun-${target}`;
  const aot = options.aot !== false;
  const host = hostBunTarget();
  if (aot && host !== bunTarget) {
    throw new Error(
      `AOT builds cannot cross-compile: target is ${bunTarget}, this host is ${
        host ?? `${process.platform}-${process.arch} (unsupported)`
      }. Build on a native ${bunTarget.replace(/^bun-/, '')} runner, or pass --no-aot for a development JIT build.`
    );
  }
  if (options.hideWindowsConsole && bunTarget !== 'bun-windows-x64') {
    throw new Error('--windows-hide-console is only valid for bun-windows-x64.');
  }

  const args = [
    process.execPath,
    'build',
    '--compile',
    `--target=${bunTarget}`,
    `--outfile=${options.outfile}`,
  ];
  if (aot) args.push('--aot', '--trim');
  else args.push('--no-aot');
  if (options.hideWindowsConsole) args.push('--windows-hide-console');
  args.push(options.entry);

  console.log(`Compiling ${bunTarget}${aot ? ' (AOT + trim)' : ' (JIT, --no-aot)'} → ${options.outfile}`);
  const proc = Bun.spawn(args, {
    cwd: options.cwd,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`bun build --compile exited with code ${code}`);
  }
}

/** Default output directory (bro/dist). */
export function distDir(scriptsDir: string = import.meta.dir): string {
  return path.join(scriptsDir, '..', 'dist');
}

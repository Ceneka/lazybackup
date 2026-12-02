import { mkdirSync } from 'fs';
import path from 'path';

const outDir = path.join(import.meta.dir, '..', 'dist');
mkdirSync(outDir, { recursive: true });

const entry = path.join(import.meta.dir, '..', 'src', 'main.ts');

const targets = [
  { target: 'bun-linux-x64', outfile: path.join(outDir, 'lazybro-linux-x64') },
  { target: 'bun-linux-arm64', outfile: path.join(outDir, 'lazybro-linux-arm64') },
  { target: 'bun-darwin-arm64', outfile: path.join(outDir, 'lazybro-darwin-arm64') },
  { target: 'bun-darwin-x64', outfile: path.join(outDir, 'lazybro-darwin-x64') },
  {
    target: 'bun-windows-x64',
    outfile: path.join(outDir, 'lazybro-windows-x64.exe'),
    // No console window: the UI, Quit and the log file are the only ways in.
    // Works when cross-compiling from Linux. --windows-icon/--windows-title do not.
    extraArgs: ['--windows-hide-console'],
  },
] as const;

for (const t of targets) {
  console.log(`Compiling ${t.target} → ${t.outfile}`);
  const extraArgs: string[] = 'extraArgs' in t ? [...t.extraArgs] : [];
  const proc = Bun.spawn(
    [
      'bun',
      'build',
      '--compile',
      `--target=${t.target}`,
      `--outfile=${t.outfile}`,
      ...extraArgs,
      entry,
    ],
    { stdout: 'inherit', stderr: 'inherit' }
  );
  const code = await proc.exited;
  if (code !== 0) {
    process.exit(code);
  }
}

console.log('Done. Binaries in bro/dist/');

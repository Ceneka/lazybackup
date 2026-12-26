import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { packLocalPathArchive } from './encrypt-artifact';

const gnuTar = String(spawnSync('tar', ['--version']).stdout).includes('GNU tar');
let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pack-exclude-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function pack(files: string[]): Promise<string[]> {
  for (const file of files) {
    await fs.mkdir(path.join(root, 'src', path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(root, 'src', file), file);
  }
  const packed = await packLocalPathArchive({
    sourcePath: path.join(root, 'src'),
    archiveBaseName: 'pack',
    enableEncryption: false,
    excludeFolder: 'back[1]',
  });
  try {
    return execFileSync('tar', ['-tzf', packed.localPath], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name && !name.endsWith('/'))
      .sort();
  } finally {
    await fs.rm(packed.tmpDir, { recursive: true, force: true });
  }
}

test('excludeFolder leaves out that folder and nothing with a similar name', async () => {
  expect(await pack(['a', 'back[1]/old', 'back[1]/src/back[1]/old', 'back1/kept', 'x/back[1]/kept'])).toEqual([
    'src/a',
    'src/back1/kept',
    'src/x/back[1]/kept',
  ]);
});

for (const deeper of ['x/src/back[1]/kept', 'src/back[1]/kept']) {
  test(`the same path deeper (${deeper}) is never dropped silently`, async () => {
    const run = pack(['a', 'back[1]/old', deeper]);
    if (gnuTar) expect(await run).toEqual(['src/a', `src/${deeper}`].sort());
    else await expect(run).rejects.toThrow('cannot leave it out without also leaving out');
  });
}

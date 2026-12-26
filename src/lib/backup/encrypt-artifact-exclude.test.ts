import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { packLocalPathArchive } from './encrypt-artifact';
import { createExcludeMatcher } from './exclude-patterns';
import { anchoredExclude } from './path-overlap';

let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pack-exclude-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

test('excluding the destination leaves out that folder and nothing with a similar name', async () => {
  const kept = ['a', 'back1/kept', 'x/back[1]/kept', 'x/src/back[1]/kept', 'src/back[1]/kept'];
  for (const file of [...kept, 'back[1]/old', 'back[1]/src/back[1]/old']) {
    await fs.mkdir(path.join(root, 'src', path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(root, 'src', file), file);
  }
  const packed = await packLocalPathArchive({
    sourcePath: path.join(root, 'src'),
    archiveBaseName: 'pack',
    enableEncryption: false,
    excludePatterns: [anchoredExclude('back[1]')],
  });
  try {
    const names = execFileSync('tar', ['-tzf', packed.localPath], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name && !name.endsWith('/'))
      .sort();
    expect(names).toEqual(kept.map((name) => `src/${name}`).sort());
  } finally {
    await fs.rm(packed.tmpDir, { recursive: true, force: true });
  }
});

test('a destination name with a backslash is excluded literally, with or without wildcards', () => {
  for (const name of ['odd\\name', 'odd\\na*me[1]']) {
    const excluded = createExcludeMatcher([anchoredExclude(name)]);
    expect(excluded(`${name}/file`)).toBe(true);
    expect(excluded('oddname/file')).toBe(false);
  }
});

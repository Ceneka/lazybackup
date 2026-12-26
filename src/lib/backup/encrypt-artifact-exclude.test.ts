import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { packLocalPathArchive } from './encrypt-artifact';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pack-exclude-'));
afterAll(() => fs.rm(root, { recursive: true, force: true }));

test('excludeFolder leaves out that folder only, not the same path deeper', async () => {
  for (const file of ['a', 'back[1]/old', 'back1/kept', 'x/src/back[1]/kept']) {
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
    const names = execFileSync('tar', ['-tzf', packed.localPath], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name && !name.endsWith('/'))
      .sort();
    expect(names).toEqual(['src/a', 'src/back1/kept', 'src/x/src/back[1]/kept']);
  } finally {
    await fs.rm(packed.tmpDir, { recursive: true, force: true });
  }
});

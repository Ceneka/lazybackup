import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { clearRecoveryWorkDir, recoveryWorkDir } from './paths';

describe('clearRecoveryWorkDir', () => {
  test('removes downloaded archives and stage scratch left by a previous process', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-recovery-paths-'));
    try {
      const dbPath = path.join(dir, 'data.db');
      const download = path.join(recoveryWorkDir(dbPath), 'job-1');
      const stage = path.join(recoveryWorkDir(dbPath), 'stage-abc');
      await fs.mkdir(download, { recursive: true });
      await fs.mkdir(stage, { recursive: true });
      await fs.writeFile(path.join(download, 'lazybackup-instance-x.tar.gz'), 'archive');
      await fs.writeFile(path.join(stage, 'extracted'), 'db');

      await clearRecoveryWorkDir(dbPath);

      await expect(fs.access(recoveryWorkDir(dbPath))).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

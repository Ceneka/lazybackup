import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { REMOTE_STANDARD_PATH } from './remote-path';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-remote-path-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function tool(name: string): Promise<void> {
  await fs.writeFile(path.join(dir, name), '#!/bin/sh\necho from-server-path\n', { mode: 0o755 });
}

function run(command: string) {
  return spawnSync('/bin/sh', ['-c', `${REMOTE_STANDARD_PATH}; ${command}`], {
    encoding: 'utf8',
    env: { PATH: dir },
  });
}

describe('REMOTE_STANDARD_PATH', () => {
  test("finds a program that only the server's own PATH has", async () => {
    await tool('lb-only-here');
    expect(run('lb-only-here').stdout).toBe('from-server-path\n');
  });

  test("the standard folders win over the server's own PATH", async () => {
    await tool('sh');
    expect(run('command -v sh').stdout.trim()).not.toBe(path.join(dir, 'sh'));
  });

  test('looks in the NixOS system profile', () => {
    expect(run('echo "$PATH"').stdout.trim().split(':')).toContain('/run/current-system/sw/bin');
  });
});

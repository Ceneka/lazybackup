import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { SshSession } from '@/lib/ssh/session';
import { landLocalFileArtifact } from './land-file';
import {
  buildRemotePartialSweepCommand,
  commitRemotePartial,
  PARTIAL_ARCHIVE_RE,
  partialArchiveName,
} from './partial-artifact';

let root: string;
let dest: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-partial-'));
  dest = path.join(root, 'dest');
  await fs.mkdir(dest);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const sh = async (command: string) => {
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  return { stdout: result.stdout, stderr: result.stderr, code: result.status };
};

async function archive(content: string): Promise<string> {
  const file = path.join(root, `src-${content}`);
  await fs.writeFile(file, content);
  return file;
}

describe('partial archive names', () => {
  test('every archive kind gets a name the startup sweep recognises', () => {
    for (const base of ['v.tar.gz', 'db.sql.gz', 'db.sqlite.gz']) {
      expect(PARTIAL_ARCHIVE_RE.test(partialArchiveName(base))).toBe(true);
      expect(PARTIAL_ARCHIVE_RE.test(partialArchiveName(`${base}.age`))).toBe(true);
    }
  });
});

describe('local archive landing', () => {
  test('the previous archive is replaced by a rename, never overwritten', async () => {
    const final = path.join(dest, 'db.sql.gz.age');
    await fs.writeFile(final, 'previous');
    // A second link shows whether the old file itself was written to.
    await fs.link(final, path.join(root, 'old'));
    const landed = await landLocalFileArtifact({
      localFilePath: await archive('next'),
      archiveName: 'db.sql.gz.age',
      destinationKind: 'local',
      localDestination: dest,
    });
    expect(landed.artifactPath).toBe(final);
    expect(await fs.readFile(final, 'utf8')).toBe('next');
    expect(await fs.readFile(path.join(root, 'old'), 'utf8')).toBe('previous');
    expect(await fs.readdir(dest)).toEqual(['db.sql.gz.age']);
  });

  test('a landing that cannot finish leaves no partial and no damage', async () => {
    // The final name is a folder: the rename fails after the copy.
    await fs.mkdir(path.join(dest, 'db.sql.gz'));
    await fs.writeFile(path.join(dest, 'db.sql.gz', 'mine'), 'x');
    await expect(
      landLocalFileArtifact({
        localFilePath: await archive('next'),
        archiveName: 'db.sql.gz',
        destinationKind: 'local',
        localDestination: dest,
      })
    ).rejects.toThrow();
    expect(await fs.readdir(dest)).toEqual(['db.sql.gz']);
  });
});

describe('remote archive landing', () => {
  // Stand-ins that copy to the "remote" path on this machine.
  async function landOverSsh(tool: 'rsync' | 'ssh', copy: string, content = 'next') {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin, { recursive: true });
    const script = `#!/bin/sh\nfor last; do src="$prev"; prev="$last"; done\ntarget="\${last#*:}"\n${copy}\n`;
    await fs.writeFile(path.join(bin, tool), script, { mode: 0o755 });
    const commands: string[] = [];
    const session = {
      execCommand: async (command: string) => {
        commands.push(command);
        if (/rsync/.test(command)) {
          return tool === 'rsync'
            ? { stdout: '/usr/bin/rsync\nrsync  version 3.2.7\n', stderr: '', code: 0 }
            : { stdout: '', stderr: 'not found', code: 127 };
        }
        return sh(command);
      },
    } as unknown as SshSession;
    const previous = {
      PATH: process.env.PATH,
      SSH_KEYS_PATH: process.env.SSH_KEYS_PATH,
      LAZYBACKUP_KNOWN_HOSTS: process.env.LAZYBACKUP_KNOWN_HOSTS,
    };
    process.env.PATH = `${bin}:${previous.PATH}`;
    process.env.SSH_KEYS_PATH = path.join(root, 'keys');
    process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(root, 'known_hosts');
    try {
      const landed = await landLocalFileArtifact({
        localFilePath: await archive(content),
        archiveName: 'v.tar.gz',
        destinationKind: 'server',
        remoteDestination: dest,
        destSsh: session,
        destinationServer: {
          id: 's',
          name: 's',
          host: 'example.invalid',
          port: 22,
          username: 'u',
          authType: 'key',
          privateKey: 'test-key',
        } as unknown as Parameters<typeof landLocalFileArtifact>[0]['destinationServer'],
      });
      return { landed, commands };
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  // rsync gets a source and a target; ssh gets the remote command and the bytes on stdin.
  const uploads = {
    rsync: {
      good: 'echo "$target" > "$ROOT/target"; cat "$src" > "$target"',
      cut: 'printf ne > "$target"; echo "connection lost" >&2; exit 12',
      corrupt: 'printf nXxt > "$target"',
    },
    ssh: {
      good: 'echo "$last" | grep -o "[^/]*[.]partial" | head -n 1 > "$ROOT/target"; sh -c "$last"',
      cut: 'head -c 2 | sh -c "$last"',
      corrupt: 'cat > /dev/null; printf nXxt | sh -c "$last"',
    },
  };
  for (const tool of ['rsync', 'ssh'] as const) {
    test(`${tool}: uploads under a temporary name, then renames`, async () => {
      const final = path.join(dest, 'v.tar.gz');
      await fs.writeFile(final, 'previous');
      const { landed } = await landOverSsh(
        tool,
        // The final name must still hold the previous archive during the upload.
        `ROOT='${root}'\ncat '${final}' > "$ROOT/during"\n${uploads[tool].good}`
      );
      expect(landed.artifactPath).toBe(final);
      expect(await fs.readFile(final, 'utf8')).toBe('next');
      expect(await fs.readFile(path.join(root, 'during'), 'utf8')).toBe('previous');
      const target = path.basename((await fs.readFile(path.join(root, 'target'), 'utf8')).trim());
      expect(target).toMatch(PARTIAL_ARCHIVE_RE);
      expect(await fs.readdir(dest)).toEqual(['v.tar.gz']);
    });

    test(`${tool}: a cut or corrupted upload keeps the previous archive`, async () => {
      await fs.writeFile(path.join(dest, 'v.tar.gz'), 'previous');
      await expect(
        landOverSsh(tool, uploads[tool].cut)
      ).rejects.toThrow();
      await expect(landOverSsh(tool, uploads[tool].corrupt)).rejects.toThrow(/mismatch/);
      expect(await fs.readFile(path.join(dest, 'v.tar.gz'), 'utf8')).toBe('previous');
      expect(await fs.readdir(dest)).toEqual(['v.tar.gz']);
    });
  }

  test('commit checks the size and refuses a folder with the final name', async () => {
    const partialPath = path.join(dest, partialArchiveName("it's.tar.gz"));
    const finalPath = path.join(dest, "it's.tar.gz");
    await fs.writeFile(partialPath, '12345');
    await expect(
      commitRemotePartial(sh, { partialPath, finalPath, expectedSize: 6 })
    ).rejects.toThrow(/size 5, expected 6/);
    await commitRemotePartial(sh, { partialPath, finalPath, expectedSize: 5 });
    expect(await fs.readFile(finalPath, 'utf8')).toBe('12345');

    await fs.writeFile(partialPath, '1');
    await fs.mkdir(path.join(dest, 'dir.tar.gz'));
    await expect(
      commitRemotePartial(sh, {
        partialPath,
        finalPath: path.join(dest, 'dir.tar.gz'),
        expectedSize: 1,
      })
    ).rejects.toThrow(/a directory with that name exists/);
  });

  test('the remote sweep removes only old partials of the same archive', async () => {
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const hex = createHash('md5').update('x').digest('hex').slice(0, 16);
    const files = {
      [`.v[1].tar.gz.${hex}.partial`]: old,
      [`.v[1].tar.gz.${hex.split('').reverse().join('')}.partial`]: new Date(),
      [`.v1.tar.gz.${hex}.partial`]: old,
      [`.v[1].tar.gz.user.partial`]: old,
      'v[1].tar.gz': old,
    };
    for (const [name, time] of Object.entries(files)) {
      await fs.writeFile(path.join(dest, name), 'x');
      await fs.utimes(path.join(dest, name), time, time);
    }
    const result = await sh(buildRemotePartialSweepCommand(dest, 'v[1].tar.gz'));
    expect(result.code).toBe(0);
    expect((await fs.readdir(dest)).sort()).toEqual(Object.keys(files).slice(1).sort());
  });
});

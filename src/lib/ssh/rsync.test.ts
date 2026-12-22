import { describe, expect, test } from 'bun:test';
import {
  buildFindCommand,
  assertLinkDest,
  assertRsyncMetadataCapabilities,
  buildRsyncArgv,
  buildRsyncCommand,
  parseRsyncVersionCapabilities,
  buildScpArgv,
  remotePathShellWord,
  runRsync,
  runScp,
  shellSingleQuote,
  sshUserHost,
  withTransferSshKeepalive,
} from './rsync';

describe('shellSingleQuote', () => {
  test('escapes single quotes', () => {
    expect(shellSingleQuote("foo'bar")).toBe(`'foo'\\''bar'`);
  });
});

describe('sshUserHost', () => {
  test('joins user@host', () => {
    expect(sshUserHost('deploy', '10.0.0.1')).toBe('deploy@10.0.0.1');
  });

  test('rejects newlines', () => {
    expect(() => sshUserHost('u\n', 'host')).toThrow();
    expect(() => sshUserHost('u', 'host\n')).toThrow();
  });

  test('rejects option-like usernames', () => {
    expect(() => sshUserHost('-oProxyCommand=x', 'host')).toThrow(
      /must not start with "-"/
    );
  });
});

describe('buildRsyncArgv', () => {
  test('passes excludes as argv --exclude=', () => {
    const argv = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
      excludePatterns: ['*.log', "foo'bar"],
    });
    expect(argv[0]).toBe('-avz');
    expect(argv).toContain('--exclude=*.log');
    expect(argv).toContain("--exclude=foo'bar");
    expect(argv.at(-2)).toBe('/src/');
    expect(argv.at(-1)).toBe('/dest');
    expect(argv.join(' ')).not.toContain('--exclude="');
  });

  test('includes --delete when deleteExtraneous is set', () => {
    const argv = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
      deleteExtraneous: true,
    });
    expect(argv).toContain('--delete');
    expect(argv.indexOf('--delete')).toBeGreaterThan(argv.indexOf('--safe-links'));
    expect(argv).not.toContain('--delete-excluded');
  });

  test('omits --delete by default', () => {
    const argv = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
    });
    expect(argv).not.toContain('--delete');
  });

  test('rejects newline in paths', () => {
    expect(() =>
      buildRsyncArgv({ sourcePath: '/src\n/evil', destinationPath: '/dest' })
    ).toThrow(/invalid characters/i);
  });

  test('rejects option-like positional paths', () => {
    expect(() =>
      buildRsyncArgv({
        sourcePath: '--rsync-path=touch /tmp/pwned',
        destinationPath: '/dest',
      })
    ).toThrow(/must not start with "-"/);
    expect(() =>
      buildRsyncArgv({
        sourcePath: '/src',
        destinationPath: '-e/tmp/pwned',
      })
    ).toThrow(/must not start with "-"/);
  });

  test('adds --bwlimit only when a bandwidth limit is set', () => {
    const limited = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
      bandwidthLimitKbps: 2560,
    });
    expect(limited).toContain('--bwlimit=2560');

    const unlimited = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
    });
    expect(unlimited.some((arg) => arg.startsWith('--bwlimit'))).toBe(false);

    expect(() =>
      buildRsyncArgv({
        sourcePath: '/src/',
        destinationPath: '/dest',
        bandwidthLimitKbps: 0,
      })
    ).toThrow(/Invalid bandwidth limit/);
  });
});

describe('buildScpArgv', () => {
  const base = {
    port: 22,
    keyPath: '/tmp/key',
    knownHostsPath: '/tmp/known_hosts',
  };

  test('converts KiB/s to scp Kbit/s with -l', () => {
    const argv = buildScpArgv({ ...base, bandwidthLimitKbps: 2560 });
    expect(argv).toContain('-l');
    expect(argv[argv.indexOf('-l') + 1]).toBe('20480');
  });

  test('omits -l without a limit', () => {
    expect(buildScpArgv(base)).not.toContain('-l');
  });
});

describe('runRsync / runScp abort signals', () => {
  test('an already-aborted signal refuses to start the child', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(runRsync(['--version'], { signal: controller.signal })).rejects.toBeTruthy();
    await expect(runScp([], { signal: controller.signal })).rejects.toBeTruthy();
  });
});

describe('transfer SSH keepalives', () => {
  const base = { port: 22, keyPath: '/tmp/key', knownHostsPath: '/tmp/known_hosts' };

  test('scp argv carries connect and server-alive limits', () => {
    const argv = buildScpArgv(base);
    for (const option of [
      'ConnectTimeout=20',
      'ServerAliveInterval=30',
      'ServerAliveCountMax=6',
    ]) {
      expect(argv).toContain(option);
    }
    expect(argv.filter((arg) => arg === '-o').length).toBeGreaterThanOrEqual(3);
  });

  test('keeps options that are already set instead of duplicating them', () => {
    const argv = withTransferSshKeepalive([
      'ssh',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ConnectTimeout=5',
    ]);
    expect(
      argv.filter((arg) => arg === 'ServerAliveInterval=15').length
    ).toBe(1);
    expect(argv).not.toContain('ServerAliveInterval=30');
    expect(argv).not.toContain('ConnectTimeout=20');
    expect(argv).toContain('ConnectTimeout=5');
    // The one missing option is still appended.
    expect(argv).toContain('ServerAliveCountMax=6');
  });
});

describe('buildRsyncCommand', () => {
  test('single-quotes interpolated values for remote shells', () => {
    const cmd = buildRsyncCommand('/src', '/dest', ['*.tmp']);
    expect(cmd.startsWith('rsync ')).toBe(true);
    expect(cmd).toContain(shellSingleQuote('/src'));
    expect(cmd).toContain(shellSingleQuote('--exclude=*.tmp'));
    expect(cmd).not.toContain('--exclude="');
  });
});

describe('remotePathShellWord', () => {
  test('expands ~ consistently with rsync/scp and quotes the rest', () => {
    expect(remotePathShellWord('~/rest dir')).toBe(`"$HOME"/'rest dir'`);
    expect(remotePathShellWord('~')).toBe('"$HOME"');
    expect(remotePathShellWord('/srv/backups')).toBe(`'/srv/backups'`);
    expect(() => remotePathShellWord('')).toThrow();
  });
});

describe('buildFindCommand', () => {
  test('quotes remote path and does not interpolate excludes into double quotes', () => {
    const cmd = buildFindCommand('/var/www', ['*.log', 'secret"file']);
    expect(cmd).toContain("cd '/var/www'");
    expect(cmd).toContain('find .');
    expect(cmd).toContain(shellSingleQuote('./*.log'));
    expect(cmd).not.toContain('find "/var/www"');
    expect(cmd).not.toContain('| sed');
  });

  test('expands ~ server-side like rsync', () => {
    const cmd = buildFindCommand('~/www');
    expect(cmd).toContain(`cd "$HOME"/'www'`);
  });

  test('rejects newline in remote path', () => {
    expect(() => buildFindCommand('/tmp/\n/etc')).toThrow();
  });
});

describe('link-dest', () => {
  test('adds --link-dest for a sibling version folder', () => {
    const argv = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest/2026-08-08_10-00-00',
      linkDest: '../2026-08-07_10-00-00-2',
    });
    expect(argv).toContain('--link-dest=../2026-08-07_10-00-00-2');
  });

  test('refuses anything that is not a sibling version folder', () => {
    for (const bad of ['/etc', '../../x', '../2026-08-07', '--rsync-path=x', '../2026-08-07_10-00-00/..']) {
      expect(() => assertLinkDest(bad)).toThrow();
    }
  });
});


describe('preserveMetadata rsync options', () => {
  test('adds -H -A -X -S --numeric-ids only when enabled', () => {
    const plain = buildRsyncArgv({ sourcePath: '/src/', destinationPath: '/dest' });
    for (const flag of ['-H', '-A', '-X', '-S', '--numeric-ids']) {
      expect(plain).not.toContain(flag);
    }
    const kept = buildRsyncArgv({
      sourcePath: '/src/',
      destinationPath: '/dest',
      preserveMetadata: true,
    });
    expect(kept.slice(0, 8)).toEqual([
      '-avz',
      '--stats',
      '--safe-links',
      '-H',
      '-A',
      '-X',
      '-S',
      '--numeric-ids',
    ]);
  });

  test('parses ACL/xattr support from rsync --version', () => {
    expect(
      parseRsyncVersionCapabilities(
        'rsync  version 3.2.8  protocol version 31\nCapabilities:\n  ACLs, xattrs, hardlinks'
      )
    ).toEqual({ acls: true, xattrs: true });
    expect(
      parseRsyncVersionCapabilities('  no ACLs, xattrs, hardlinks')
    ).toEqual({ acls: false, xattrs: true });
    expect(
      parseRsyncVersionCapabilities('  ACLs, no xattrs, hardlinks')
    ).toEqual({ acls: true, xattrs: false });
  });

  test('missing ACL or xattr support produces an actionable error', () => {
    expect(() =>
      assertRsyncMetadataCapabilities(
        { available: true, acls: false, xattrs: true, detail: 'rsync 3.0' },
        'source server box'
      )
    ).toThrow(/source server box does not support ACLs.*ACL and xattr support.*preserveMetadata/i);
    expect(() =>
      assertRsyncMetadataCapabilities(
        { available: true, acls: true, xattrs: false, detail: 'rsync 3.0' },
        'destination server box'
      )
    ).toThrow(/does not support xattrs/);
    expect(() =>
      assertRsyncMetadataCapabilities(
        { available: false, acls: false, xattrs: false, detail: 'ENOENT' },
        'the LazyBackup host'
      )
    ).toThrow(/rsync is not available on the LazyBackup host/);
  });
});

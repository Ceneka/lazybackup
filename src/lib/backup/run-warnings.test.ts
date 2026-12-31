import { describe, expect, test } from 'bun:test';
import {
  buildLifecycleCommandLog,
  buildPreBackupLog,
  combineBackupLog,
  formatPreBackupCommandLog,
  LOG_SECTION,
} from './log-format';
import { hasRunWarnings, listRunWarnings } from './run-warnings';

const log = (transfer: string, pre = '', post = '') =>
  combineBackupLog(pre, transfer, 'rsync', '', '', post);

describe('hasRunWarnings', () => {
  test.each([
    'WARNING: 2 file(s) vanished from the source while the backup was reading it:',
    'warning: a.txt vanished before it could be read; skipped',
    'Incremental source: warning: a.txt changed while being read; it will be fetched again next run',
    'Full source tar: warning: a.txt (vanished; skipped)',
    'Full source tar: and 3 more warnings',
    'Retention failed: EACCES',
    'Retention failed for 4 more item(s)',
    'Low disk space: /tmp has 1.0 GB free, below 2.0 GB',
    'Chunk GC warning: skipped on the last 3 runs',
    'WARNING: Containers not started on this host: app (docker start failed)',
  ])('%s', (line) => {
    expect(hasRunWarnings(log(`sending incremental file list\n${line}\ntotal size is 1`))).toBe(true);
  });

  test('links left out by rsync count: they are not in the backup', () => {
    expect(hasRunWarnings(log('ignoring unsafe symlink "a" -> "/etc/a"'))).toBe(true);
  });

  test('a clean log, a file called like a warning and an empty log do not count', () => {
    expect(hasRunWarnings(log('docs/WARNING: read me.txt\nerrors/warning.log\nSize: 12 bytes'))).toBe(false);
    expect(hasRunWarnings(null)).toBe(false);
    expect(hasRunWarnings('')).toBe(false);
  });

  test('the notice MariaDB prints on every dump does not count', () => {
    const noise =
      'WARNING: option --ssl-verify-server-cert is disabled, because of an insecure passwordless login.';
    expect(hasRunWarnings(log(noise))).toBe(false);
    expect(listRunWarnings(log(`${noise}\nWARNING: database app has no tables`)).total).toBe(1);
  });

  test("the output of the user's commands does not count, a failed post-backup command does", () => {
    const command = formatPreBackupCommandLog('make', {
      stdout: 'WARNING: deprecated flag',
      stderr: 'warning: something',
      code: 0,
    });
    const pre = buildPreBackupLog([command]);
    const post = buildLifecycleCommandLog(LOG_SECTION.postBackup, [command]);
    expect(hasRunWarnings(log('Size: 12 bytes', pre, post))).toBe(false);
    expect(hasRunWarnings(log('WARNING: x', pre, post))).toBe(true);
    const failed = buildLifecycleCommandLog(LOG_SECTION.postBackup, [
      command,
      'Post-backup command failed (exit 1): make',
    ]);
    expect(listRunWarnings(log('Size: 12 bytes', pre, failed)).lines).toEqual([
      'Post-backup command failed (exit 1): make',
    ]);
  });
});

test('lists the first lines and counts all of them', () => {
  const transfer = Array.from({ length: 8 }, (_, n) => `WARNING: ${n}`).join('\r\n');
  expect(listRunWarnings(log(transfer), 2)).toEqual({ lines: ['WARNING: 0', 'WARNING: 1'], total: 8 });
});

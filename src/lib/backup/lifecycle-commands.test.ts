import { describe, expect, test } from 'bun:test';
import {
  buildLifecycleEnvPrefix,
  formatLifecycleCommandBudget,
  formatLifecycleFailureLines,
  LB_ERROR_MAX_CHARS,
  oneLineHookError,
  runLifecycleCommands,
  type LifecycleCommandResult,
} from './lifecycle-commands';

describe('buildLifecycleEnvPrefix', () => {
  test('exports every LB_* variable with shell-safe quoting', () => {
    const prefix = buildLifecycleEnvPrefix({
      backupId: 'cfg-1',
      backupName: "Nightly 'web' $HOME",
      historyId: 'hist-1',
      status: 'success',
      artifactPath: '/backups/web dir/file.tar.gz',
    });

    expect(prefix.startsWith('export ')).toBe(true);
    expect(prefix.endsWith(';')).toBe(true);
    expect(prefix).toContain("LB_BACKUP_ID='cfg-1'");
    expect(prefix).toContain(
      "LB_BACKUP_NAME='Nightly '\\''web'\\'' $HOME'"
    );
    expect(prefix).toContain("LB_HISTORY_ID='hist-1'");
    expect(prefix).toContain("LB_STATUS='success'");
    expect(prefix).toContain("LB_ARTIFACT='/backups/web dir/file.tar.gz'");
    expect(prefix).toContain("LB_ERROR=''");
  });

  test('exports LB_STATUS=cancelled with an empty LB_ERROR on a cancel', () => {
    const prefix = buildLifecycleEnvPrefix({
      backupId: 'cfg-1',
      historyId: 'hist-1',
      status: 'cancelled',
      errorMessage: 'Cancelled by user',
    });
    expect(prefix).toContain("LB_STATUS='cancelled'");
    expect(prefix).toContain("LB_ERROR=''");
  });

  test('collapses a failure message to one line and caps LB_ERROR', () => {
    const error = `line one\nline two\r\n${'x'.repeat(600)}`;
    const prefix = buildLifecycleEnvPrefix({
      status: 'failed',
      errorMessage: error,
    });
    const match = /LB_ERROR='(.*)';$/.exec(prefix);
    expect(match).not.toBeNull();
    const value = match![1];
    expect(value).not.toContain('\n');
    expect(value.startsWith('line one line two')).toBe(true);
    expect(value.length).toBe(LB_ERROR_MAX_CHARS);
  });

  test('oneLineHookError trims and leaves short messages alone', () => {
    expect(oneLineHookError('  boom  ')).toBe('boom');
    expect(oneLineHookError(null)).toBe('');
    expect(oneLineHookError(undefined)).toBe('');
  });
});

describe('runLifecycleCommands', () => {
  test('prefixes every command, runs them in order and captures output', async () => {
    const seen: string[] = [];
    const result = await runLifecycleCommands({
      commandsText: 'docker restart app\nflush-cache\n',
      envPrefix: "LB_STATUS='success'",
      label: 'post-backup',
      budgetMs: 60_000,
      execute: async (command): Promise<LifecycleCommandResult> => {
        seen.push(command);
        return { stdout: `ok ${command}`, stderr: '', code: 0 };
      },
    });

    expect(seen).toEqual([
      "LB_STATUS='success' docker restart app",
      "LB_STATUS='success' flush-cache",
    ]);
    expect(result.failures).toEqual([]);
    expect(result.log).toContain('$ docker restart app');
    expect(result.log).toContain('exit code: 0');
    expect(result.log.indexOf('docker restart app')).toBeLessThan(
      result.log.indexOf('flush-cache')
    );
  });

  test('records a non-zero exit without throwing', async () => {
    const result = await runLifecycleCommands({
      commandsText: 'true\nfalse\ntrue',
      envPrefix: '',
      label: 'post-backup',
      budgetMs: 60_000,
      execute: async (command): Promise<LifecycleCommandResult> =>
        command === 'false'
          ? { stdout: '', stderr: 'nope', code: 7 }
          : { stdout: '', stderr: '', code: 0 },
    });

    expect(result.failures).toEqual([{ command: 'false', code: 7, stderr: 'nope' }]);
    expect(result.log).toContain('$ false');
    expect(result.log).toContain('exit code: 7');
    expect(result.log).toContain('--- stderr ---\nnope');
  });

  test('records a thrown command error with its output', async () => {
    const result = await runLifecycleCommands({
      commandsText: 'explode',
      envPrefix: '',
      label: 'on-failure',
      budgetMs: 60_000,
      execute: async () => {
        const error = Object.assign(new Error('Command failed: explode'), {
          code: 3,
          stdout: 'partial',
          stderr: 'bad things',
        });
        throw error;
      },
    });

    expect(result.failures).toEqual([
      { command: 'explode', code: 3, stderr: 'bad things' },
    ]);
    expect(result.log).toContain('--- stdout ---\npartial');
    expect(result.log).toContain('--- stderr ---\nbad things');
  });

  test('formats a killed command as a timeout', async () => {
    const result = await runLifecycleCommands({
      commandsText: 'sleep 999',
      envPrefix: '',
      label: 'on-failure',
      budgetMs: 30_000,
      execute: async () => {
        const error = Object.assign(new Error('Command failed: sleep 999'), {
          killed: true,
          signal: 'SIGTERM',
        });
        throw error;
      },
    });

    expect(result.failures[0]?.code).toBeNull();
    expect(result.failures[0]?.stderr).toContain('timed out after 30s');
  });

  test('stops at the budget and skips the remaining commands', async () => {
    let clock = 0;
    const seen: string[] = [];
    const result = await runLifecycleCommands({
      commandsText: 'one\ntwo\nthree',
      envPrefix: '',
      label: 'on-failure',
      budgetMs: 15,
      now: () => clock,
      execute: async (command) => {
        seen.push(command);
        clock += 10;
        return { stdout: '', stderr: '', code: 0 };
      },
    });

    expect(seen).toEqual(['one', 'two']);
    expect(result.log).toContain('time limit reached, 1 command(s) not run');
  });

  test('returns an empty log when there are no commands', async () => {
    const result = await runLifecycleCommands({
      commandsText: '\n \n',
      envPrefix: '',
      label: 'post-backup',
      budgetMs: 60_000,
      execute: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    expect(result.log).toBe('');
    expect(result.failures).toEqual([]);
  });
});

describe('formatLifecycleFailureLines', () => {
  test('uses the documented post-backup wording with exit code and detail', () => {
    const line = formatLifecycleFailureLines('post-backup', [
      { command: 'docker restart app', code: 7, stderr: 'no such container\nsecond line' },
    ]);
    expect(line).toBe(
      'Post-backup command failed (exit 7): docker restart app — no such container second line'
    );
  });

  test('uses on-failure wording and unknown exit codes', () => {
    expect(
      formatLifecycleFailureLines('on-failure', [
        { command: 'notify.sh', code: null, stderr: '' },
      ])
    ).toBe('On-failure command failed (exit unknown): notify.sh');
  });

  test('formats budgets compactly', () => {
    expect(formatLifecycleCommandBudget(30_000)).toBe('30s');
    expect(formatLifecycleCommandBudget(60_000)).toBe('1m');
    expect(formatLifecycleCommandBudget(90_000)).toBe('1m 30s');
    expect(formatLifecycleCommandBudget(300_000)).toBe('5m');
  });
});

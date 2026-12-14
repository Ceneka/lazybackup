import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_SSH_CONNECT_BACKOFF_MS,
  DEFAULT_SSH_CONNECT_MAX_ATTEMPTS,
  isTransientSshConnectError,
  summarizeSshConnectError,
  withConnectRetry,
} from './connect-retry';

describe('isTransientSshConnectError', () => {
  const transientCases = [
    'ssh: connect to host example.com port 22: Connection timed out',
    'ssh: connect to host example.com port 22: Connection reset by peer',
    'Connection closed by 203.0.113.10 port 22',
    'kex_exchange_identification: read: Connection reset by peer',
    'ssh_exchange_identification: Connection closed by remote host',
    'kex_exchange_identification: banner exchange: Connection closed',
    'ssh: connect to host example.com port 22: Connection refused',
    'ssh: connect to host example.com port 22: No route to host',
    'ssh: connect to host example.com port 22: Network is unreachable',
    'ssh: Could not resolve hostname example.com: Temporary failure in name resolution',
    'ssh: Could not resolve hostname example.com: Name or service not known',
    'write: Broken pipe',
    'mux_client_request_session: session request failed',
    'ControlSocket /tmp/lbcm-abc/sock already exists, disabling multiplexing',
    'spawn ssh EAGAIN',
    'spawn ssh EMFILE',
    'spawn ssh ENFILE',
    'connect ETIMEDOUT',
    'read ECONNRESET',
  ];

  for (const message of transientCases) {
    test(`transient: ${message}`, () => {
      expect(isTransientSshConnectError(message)).toBe(true);
    });
  }

  test('classification is case-insensitive', () => {
    expect(isTransientSshConnectError('SSH: CONNECTION TIMED OUT')).toBe(true);
    expect(isTransientSshConnectError('KEX_EXCHANGE_IDENTIFICATION: BANNER EXCHANGE')).toBe(true);
  });

  test('reads the local errno code from an Error object', () => {
    const error = Object.assign(new Error('spawn ssh failed'), { code: 'ETIMEDOUT' });
    expect(isTransientSshConnectError(error)).toBe(true);
    const reset = Object.assign(new Error('spawn ssh failed'), { code: 'ECONNRESET' });
    expect(isTransientSshConnectError(reset)).toBe(true);
  });

  const nonRetryableCases = [
    'root@example.com: Permission denied (publickey,password).',
    'Host key verification failed.',
    'REMOTE HOST IDENTIFICATION HAS CHANGED!',
    '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nHost key verification failed.',
    'Too many authentication failures',
    'SSH authentication failed for root@example.com:2222',
    'SSH host key mismatch for [example.com]:2222. Refusing to connect.',
    'Load key "/tmp/id": incorrect passphrase supplied to decrypt private key',
    'Invalid SSH private key',
    'Invalid authentication configuration',
    'Password authentication needs an executable SSH temp directory: ... Permission denied',
    'Cancelled by user',
    'Cancelled: run exceeded its time limit of 1 min',
    'AbortError: The operation was aborted',
  ];

  for (const message of nonRetryableCases) {
    test(`non-retryable: ${message.replace(/\n/g, ' ')}`, () => {
      expect(isTransientSshConnectError(message)).toBe(false);
    });
  }

  test('auth/host-key errors win over a transient-looking substring', () => {
    expect(
      isTransientSshConnectError(
        'ssh: connect to host example.com port 22: Connection reset by peer\n' +
          'root@example.com: Permission denied (publickey).'
      )
    ).toBe(false);
    expect(
      isTransientSshConnectError(
        'Connection refused\nREMOTE HOST IDENTIFICATION HAS CHANGED!'
      )
    ).toBe(false);
  });

  test('empty input is not retryable', () => {
    expect(isTransientSshConnectError('')).toBe(false);
    expect(isTransientSshConnectError(null)).toBe(false);
  });
});

describe('summarizeSshConnectError', () => {
  test('returns a short label for known causes', () => {
    expect(
      summarizeSshConnectError(
        'SSH connection to root@example.com:2222 timed out: ' +
          'ssh: connect to host example.com port 2222: Connection timed out'
      )
    ).toBe('Connection timed out');
    expect(summarizeSshConnectError('mux_client_request_session: session request failed')).toBe(
      'mux_client_request_session'
    );
    expect(
      summarizeSshConnectError('ControlSocket /tmp/lbcm-abc/sock already exists')
    ).toBe('ControlSocket already exists');
  });

  test('falls back to a compact single line', () => {
    const error = new Error('first line\n\nsome   long\ndetail');
    expect(summarizeSshConnectError(error)).toBe('first line');
  });
});

describe('withConnectRetry', () => {
  test('retries transient failures with 2s/5s backoff and logs each retry', async () => {
    const errors = [
      new Error('ssh: connect to host example.com port 22: Connection timed out'),
      new Error('ssh: connect to host example.com port 22: Connection timed out'),
    ];
    const attempts: number[] = [];
    const sleeps: number[] = [];
    const retryLines: string[] = [];
    const cleanups: unknown[] = [];

    const result = await withConnectRetry(
      async (attempt) => {
        attempts.push(attempt);
        if (attempt <= errors.length) throw errors[attempt - 1];
        return 'session';
      },
      {
        target: 'root@example.com:2222',
        onRetry: (message, info) => {
          retryLines.push(message);
          expect(info.attempt).toBe(retryLines.length + 1);
          expect(info.maxAttempts).toBe(3);
        },
        cleanup: async (error) => {
          cleanups.push(error);
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }
    );

    expect(result).toBe('session');
    expect(DEFAULT_SSH_CONNECT_MAX_ATTEMPTS).toBe(3);
    expect(DEFAULT_SSH_CONNECT_BACKOFF_MS).toEqual([2000, 5000]);
    expect(attempts).toEqual([1, 2, 3]);
    expect(sleeps).toEqual([2000, 5000]);
    expect(cleanups).toEqual(errors);
    expect(retryLines).toEqual([
      'SSH connection to root@example.com:2222 failed (Connection timed out); retrying in 2s (attempt 2/3)',
      'SSH connection to root@example.com:2222 failed (Connection timed out); retrying in 5s (attempt 3/3)',
    ]);
  });

  test('does not retry non-transient errors and preserves the original error', async () => {
    const original = new Error('root@example.com: Permission denied (publickey).');
    let attempts = 0;
    let cleanups = 0;
    const sleeps: number[] = [];
    const retryLines: string[] = [];
    let caught: unknown;

    try {
      await withConnectRetry(
        async () => {
          attempts += 1;
          throw original;
        },
        {
          target: 'root@example.com:2222',
          onRetry: (message) => retryLines.push(message),
          cleanup: () => {
            cleanups += 1;
          },
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(original);
    expect(attempts).toBe(1);
    expect(cleanups).toBe(0);
    expect(sleeps).toEqual([]);
    expect(retryLines).toEqual([]);
  });

  test('stops after maxAttempts and keeps the last original error', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const retryLines: string[] = [];
    let caught: unknown;

    try {
      await withConnectRetry(
        async () => {
          attempts += 1;
          throw new Error(
            `ssh: connect to host example.com port 22: Connection refused (try ${attempts})`
          );
        },
        {
          target: 'root@example.com:22',
          onRetry: (message) => retryLines.push(message),
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }
      );
    } catch (error) {
      caught = error;
    }

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([2000, 5000]);
    expect(retryLines).toHaveLength(2);
    expect((caught as Error).message).toBe(
      'ssh: connect to host example.com port 22: Connection refused (try 3)'
    );
  });

  test('honours a custom maxAttempts and backoff list', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    await expect(
      withConnectRetry(
        async () => {
          attempts += 1;
          throw new Error('Connection reset by peer');
        },
        {
          maxAttempts: 2,
          backoffMs: [250],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }
      )
    ).rejects.toThrow('Connection reset by peer');
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([250]);
  });

  test('does not attempt when the signal is already aborted', async () => {
    const reason = new Error('Cancelled by user');
    const controller = new AbortController();
    controller.abort(reason);
    let attempts = 0;
    let caught: unknown;

    try {
      await withConnectRetry(
        async () => {
          attempts += 1;
          return 'ok';
        },
        { signal: controller.signal, sleep: async () => {} }
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(reason);
    expect(attempts).toBe(0);
  });

  test('aborts the backoff immediately when the signal aborts', async () => {
    const reason = new Error('Cancelled: run exceeded its time limit of 1 min');
    const controller = new AbortController();
    let attempts = 0;
    let sleepEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      sleepEntered = resolve;
    });
    let sleptMs = 0;

    const pending = withConnectRetry(
      async () => {
        attempts += 1;
        throw new Error('ssh: connect to host example.com port 22: Connection reset by peer');
      },
      {
        signal: controller.signal,
        target: 'root@example.com:22',
        sleep: (ms, signal) => {
          sleptMs = ms;
          sleepEntered();
          return new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      }
    );

    await entered;
    expect(attempts).toBe(1);
    expect(sleptMs).toBe(2000);
    controller.abort(reason);

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reason);
    expect(attempts).toBe(1);
  });

  test('default sleep rejects promptly when aborted during the backoff', async () => {
    const reason = new Error('Cancelled by user');
    const controller = new AbortController();
    let attempts = 0;
    let guardTimer: ReturnType<typeof setTimeout> | null = null;
    const guard = new Promise<never>((_resolve, reject) => {
      guardTimer = setTimeout(() => reject(new Error('backoff did not abort promptly')), 500);
    });

    const pending = withConnectRetry(
      async () => {
        attempts += 1;
        throw new Error('Connection timed out');
      },
      {
        signal: controller.signal,
        target: 'root@example.com:22',
        backoffMs: [60_000],
        onRetry: () => {
          queueMicrotask(() => controller.abort(reason));
        },
      }
    );

    let caught: unknown;
    try {
      await Promise.race([pending, guard]);
    } catch (error) {
      caught = error;
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
    }

    expect(caught).toBe(reason);
    expect(attempts).toBe(1);
  });
});

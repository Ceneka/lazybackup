import { describe, expect, test } from 'bun:test';
import {
  applyWebhookTemplate,
  applyWebhookUrlTemplate,
  buildBackupFailedPayload,
  buildBackupOverduePayload,
  buildContainersNotStartedPayload,
  buildRestoreFailedPayload,
  notifyRestoreFailure,
  parseWebhookHeaders,
  parseWebhookMethod,
  payloadToTags,
  postFailureWebhook,
  validateFailureWebhookUrl,
} from './failure-webhook';
import { WEBHOOK_PRESETS } from './presets';

describe('WEBHOOK_PRESETS', () => {
  test('includes Gotify with header token and priority 5', () => {
    const ids = WEBHOOK_PRESETS.map((p) => p.id);
    expect(ids).toContain('gotify');
    const gotify = WEBHOOK_PRESETS.find((p) => p.id === 'gotify');
    expect(gotify?.method).toBe('POST');
    expect(gotify?.url).toBe('https://gotify.example.com/message');
    expect(gotify?.headers).toContain('X-Gotify-Key');
    expect(gotify?.headers).toContain('YOUR_APP_TOKEN');
    expect(gotify?.body).toContain('"title"');
    expect(gotify?.body).toContain('"message"');
    expect(gotify?.body).toContain('"priority": 5');
    expect(gotify?.body).toContain('{{backupName}}');
    expect(gotify?.body).toContain('{{errorMessage}}');
  });
});

describe('validateFailureWebhookUrl', () => {
  test('rejects https to IMDS / link-local', () => {
    expect(validateFailureWebhookUrl('https://169.254.169.254/').ok).toBe(false);
    expect(validateFailureWebhookUrl('http://169.254.169.254/').ok).toBe(false);
  });

  test('rejects empty', () => {
    expect(validateFailureWebhookUrl('').ok).toBe(false);
    expect(validateFailureWebhookUrl(null).ok).toBe(false);
  });

  test('accepts https', () => {
    const result = validateFailureWebhookUrl('https://hooks.example.com/x');
    expect(result).toEqual({ ok: true, url: 'https://hooks.example.com/x' });
  });

  test('accepts http localhost', () => {
    expect(validateFailureWebhookUrl('http://localhost:9999/hook').ok).toBe(true);
    expect(validateFailureWebhookUrl('http://127.0.0.1/hook').ok).toBe(true);
    expect(validateFailureWebhookUrl('http://192.168.1.10/hook').ok).toBe(true);
  });

  test('rejects http public IP literals (names are checked after DNS)', () => {
    expect(validateFailureWebhookUrl('http://8.8.8.8/hook').ok).toBe(false);
    // A public *name* is accepted at save time and refused when it resolves to
    // a public address (same deferral as the peer URL policy).
    expect(validateFailureWebhookUrl('http://example.com/hook').ok).toBe(true);
  });

  test('rejects non-http schemes', () => {
    expect(validateFailureWebhookUrl('ftp://example.com/x').ok).toBe(false);
  });
});

describe('buildBackupFailedPayload', () => {
  test('builds expected shape', () => {
    const payload = buildBackupFailedPayload({
      historyId: 'h1',
      errorMessage: 'boom',
      configId: 'c1',
      backupName: 'Daily',
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });
    expect(payload).toEqual({
      event: 'backup.failed',
      backupName: 'Daily',
      configId: 'c1',
      historyId: 'h1',
      errorMessage: 'boom',
      endedAt: '2026-08-10T12:00:00.000Z',
    });
  });

  test('includes retryAttempts and exposes it as a template tag', () => {
    const payload = buildBackupFailedPayload({
      historyId: 'h1',
      errorMessage: 'boom',
      retryAttempts: 2,
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });
    expect(payload.retryAttempts).toBe(2);
    expect(
      applyWebhookTemplate('{{retryAttempts}} retries', {
        retryAttempts: String(payload.retryAttempts),
      })
    ).toBe('2 retries');
  });
});

describe('buildBackupOverduePayload', () => {
  test('builds a backup.overdue payload with optional history id', () => {
    const payload = buildBackupOverduePayload({
      errorMessage: 'Backup is overdue: no completed run since yesterday',
      configId: 'c1',
      backupName: 'Daily',
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });
    expect(payload).toEqual({
      event: 'backup.overdue',
      backupName: 'Daily',
      configId: 'c1',
      historyId: '',
      errorMessage: 'Backup is overdue: no completed run since yesterday',
      endedAt: '2026-08-10T12:00:00.000Z',
    });
  });

  test('exposes backup.overdue as the event tag in templates', () => {
    const payload = buildBackupOverduePayload({
      historyId: 'h1',
      errorMessage: 'Backup is overdue',
      configId: 'c1',
      backupName: 'Daily',
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });
    const tags = payloadToTags(payload);
    expect(tags.event).toBe('backup.overdue');
    expect(tags.historyId).toBe('h1');
    expect(
      applyWebhookTemplate('{{event}} {{backupName}}: {{errorMessage}}', tags)
    ).toBe('backup.overdue Daily: Backup is overdue');
  });

  test('title tag names the event so presets do not say "failed" for overdue', () => {
    const overdue = payloadToTags(
      buildBackupOverduePayload({ errorMessage: 'late', backupName: 'Daily' })
    );
    const failed = payloadToTags(
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'boom' })
    );
    expect(overdue.title).toBe('Backup overdue');
    expect(failed.title).toBe('Backup failed');
    for (const preset of WEBHOOK_PRESETS) {
      expect(`${preset.headers}\n${preset.body}`).not.toContain('Backup failed');
    }
  });
});

describe('applyWebhookTemplate', () => {
  test('replaces known tags', () => {
    expect(
      applyWebhookTemplate('Hi {{backupName}}: {{errorMessage}}', {
        backupName: 'Daily',
        errorMessage: 'nope',
      })
    ).toBe('Hi Daily: nope');
  });

  test('leaves unknown tags', () => {
    expect(applyWebhookTemplate('{{unknown}}', {})).toBe('{{unknown}}');
  });

  test('URL template encodes values', () => {
    expect(
      applyWebhookUrlTemplate('https://x/?msg={{errorMessage}}', {
        errorMessage: 'disk full & busy',
      })
    ).toBe('https://x/?msg=disk%20full%20%26%20busy');
  });
});

describe('parseWebhookHeaders', () => {
  test('rejects Host and hop-by-hop overrides', () => {
    expect(parseWebhookHeaders('Host: 169.254.169.254').ok).toBe(false);
    expect(parseWebhookHeaders('Connection: keep-alive').ok).toBe(false);
    expect(parseWebhookHeaders('{"Host":"evil"}').ok).toBe(false);
  });

  test('parses line format', () => {
    const result = parseWebhookHeaders('Authorization: Bearer x\nX-Custom: 1');
    expect(result).toEqual({
      ok: true,
      headers: { Authorization: 'Bearer x', 'X-Custom': '1' },
    });
  });

  test('parses JSON object', () => {
    const result = parseWebhookHeaders('{"Authorization":"Bearer x"}');
    expect(result).toEqual({ ok: true, headers: { Authorization: 'Bearer x' } });
  });

  test('rejects bad line', () => {
    expect(parseWebhookHeaders('NoColon').ok).toBe(false);
  });
});

describe('parseWebhookMethod', () => {
  test('defaults to POST', () => {
    expect(parseWebhookMethod(undefined)).toBe('POST');
    expect(parseWebhookMethod('get')).toBe('GET');
    expect(parseWebhookMethod('PUT')).toBe('PUT');
  });
});

describe('postFailureWebhook', () => {
  test('POSTs JSON and returns ok on 200', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    };

    const payload = buildBackupFailedPayload({
      historyId: 'h1',
      errorMessage: 'fail',
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });

    const result = await postFailureWebhook('https://hooks.example.com/x', payload, {
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://hooks.example.com/x');
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      event: 'backup.failed',
      historyId: 'h1',
    });
  });

  test('POSTs backup.overdue payloads in the default JSON body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    };

    const result = await postFailureWebhook(
      'https://hooks.example.com/overdue',
      buildBackupOverduePayload({
        errorMessage: 'Backup is overdue',
        configId: 'c1',
        backupName: 'Daily',
        endedAt: new Date('2026-08-10T12:00:00.000Z'),
      }),
      { fetchImpl }
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      event: 'backup.overdue',
      configId: 'c1',
      historyId: '',
      errorMessage: 'Backup is overdue',
    });
  });

  test('applies custom body, headers, and URL tags', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    };

    const payload = buildBackupFailedPayload({
      historyId: 'h1',
      backupName: 'Daily',
      errorMessage: 'boom',
      endedAt: new Date('2026-08-10T12:00:00.000Z'),
    });

    const result = await postFailureWebhook(
      {
        url: 'https://hooks.example.com/{{historyId}}',
        method: 'POST',
        headersRaw: 'X-Name: {{backupName}}\nContent-Type: application/json',
        bodyTemplate: '{"text":"{{errorMessage}}"}',
      },
      payload,
      { fetchImpl }
    );
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe('https://hooks.example.com/h1');
    expect(calls[0].init?.headers).toMatchObject({
      'X-Name': 'Daily',
      'Content-Type': 'application/json',
    });
    expect(calls[0].init?.body).toBe('{"text":"boom"}');
  });

  test('GET skips body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    };

    const result = await postFailureWebhook(
      {
        url: 'https://kuma.example.com/api/push/t?msg={{errorMessage}}',
        method: 'GET',
        headersRaw: '',
        bodyTemplate: 'ignored',
      },
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x y' }),
      { fetchImpl }
    );
    expect(result.ok).toBe(true);
    expect(calls[0].init?.method).toBe('GET');
    expect(calls[0].init?.body).toBeUndefined();
    expect(calls[0].url).toContain('msg=x%20y');
  });

  test('does not follow a redirect to IMDS', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      urls.push(String(input));
      expect(init?.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data' },
      });
    };

    const result = await postFailureWebhook(
      'https://hooks.example.com/x',
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' }),
      { fetchImpl }
    );
    expect(result.ok).toBe(false);
    expect(result.error?.toLowerCase()).toContain('redirect');
    expect(urls).toEqual(['https://hooks.example.com/x']);
  });

  test('returns not ok on HTTP error without throwing', async () => {
    const fetchImpl: typeof fetch = async () => new Response('nope', { status: 500 });
    const result = await postFailureWebhook(
      'https://hooks.example.com/x',
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' }),
      { fetchImpl }
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('500');
  });

  test('returns not ok on invalid URL without throwing', async () => {
    const result = await postFailureWebhook(
      'not-a-url',
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' })
    );
    expect(result.ok).toBe(false);
  });
});


describe('backup.containers_not_started webhook payload', () => {
  test('names the host and containers in the payload and tags', () => {
    const payload = buildContainersNotStartedPayload({
      historyId: 'h-1',
      configId: 'cfg-1',
      backupName: 'Daily',
      host: 'server box',
      containers: ['app', 'db'],
      endedAt: new Date('2026-12-22T10:00:00.000Z'),
    });
    expect(payload.event).toBe('backup.containers_not_started');
    expect(payload.host).toBe('server box');
    expect(payload.containers).toEqual(['app', 'db']);
    expect(payload.errorMessage).toBe('Containers not started on server box: app, db');
    const tags = payloadToTags(payload);
    expect(tags.event).toBe('backup.containers_not_started');
    expect(tags.title).toBe('Containers not started after backup');
    expect(tags.errorMessage).toContain('server box');
  });
});

describe('restore.failed webhook payload', () => {
  test('builds a restore payload with restore id and target tags', () => {
    const payload = buildRestoreFailedPayload({
      restoreId: 'r-1',
      historyId: 'h-1',
      configId: 'cfg-1',
      backupName: 'Daily',
      restoreTarget: 'box · /srv/app',
      errorMessage: 'pg_restore: connection refused',
      endedAt: new Date('2026-12-22T10:00:00.000Z'),
    });
    expect(payload).toEqual({
      event: 'restore.failed',
      backupName: 'Daily',
      configId: 'cfg-1',
      historyId: 'h-1',
      restoreId: 'r-1',
      restoreTarget: 'box · /srv/app',
      errorMessage: 'pg_restore: connection refused',
      endedAt: '2026-12-22T10:00:00.000Z',
    });
    const tags = payloadToTags(payload);
    expect(tags.event).toBe('restore.failed');
    expect(tags.restoreId).toBe('r-1');
    expect(tags.restoreTarget).toBe('box · /srv/app');
    expect(tags.title).toBe('Restore failed');
    expect(
      applyWebhookTemplate('{{title}}: {{backupName}} -> {{restoreTarget}}', tags)
    ).toBe('Restore failed: Daily -> box · /srv/app');
  });

  test('notifyRestoreFailure sends restore.failed with a resolved backup name and target', async () => {
    const sent: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const ok = await notifyRestoreFailure(
      {
        restoreId: 'r-2',
        historyId: 'h-2',
        configId: 'cfg-2',
        errorMessage: 'disk full',
        target: {
          hostKind: 'server',
          serverId: 'srv-1',
          path: '/srv/app',
          database: null,
          volume: null,
          retargeted: false,
        },
        endedAt: new Date('2026-12-22T10:00:00.000Z'),
      },
      {
        loadWebhook: async () => ({
          url: 'https://hooks.example.com/x',
          method: 'POST',
          headersRaw: '',
          bodyTemplate: '',
        }),
        loadBackupName: async () => 'Nightly',
        loadServerName: async (id) => (id === 'srv-1' ? 'box' : null),
        send: async (_config, payload) => {
          sent.push({ event: payload.event, payload: payload as unknown as Record<string, unknown> });
          return { ok: true };
        },
      }
    );
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.event).toBe('restore.failed');
    expect(sent[0]!.payload).toMatchObject({
      event: 'restore.failed',
      restoreId: 'r-2',
      historyId: 'h-2',
      configId: 'cfg-2',
      backupName: 'Nightly',
      restoreTarget: 'box · /srv/app',
      errorMessage: 'disk full',
    });
  });

  test('notifyRestoreFailure falls back to the server id when the name lookup fails', async () => {
    const targets: Array<string | undefined> = [];
    const ok = await notifyRestoreFailure(
      {
        restoreId: 'r-6',
        historyId: 'h-6',
        configId: 'cfg-6',
        errorMessage: 'boom',
        target: {
          hostKind: 'server',
          serverId: 'srv-1',
          path: '/srv/app',
          database: null,
          volume: null,
          retargeted: false,
        },
      },
      {
        loadWebhook: async () => ({
          url: 'https://hooks.example.com/x',
          method: 'POST',
          headersRaw: '',
          bodyTemplate: '',
        }),
        loadBackupName: async () => 'Nightly',
        loadServerName: async () => {
          throw new Error('database is locked');
        },
        send: async (_config, payload) => {
          targets.push(payload.restoreTarget);
          return { ok: true };
        },
      }
    );
    expect(ok).toBe(true);
    expect(targets).toEqual(['srv-1 · /srv/app']);
  });

  test('notifyRestoreFailure is silent without a webhook and never throws on failure', async () => {
    let sends = 0;
    expect(
      await notifyRestoreFailure(
        { restoreId: 'r-3', historyId: 'h-3', configId: 'cfg-3', errorMessage: 'boom' },
        {
          loadWebhook: async () => null,
          send: async () => {
            sends += 1;
            return { ok: true };
          },
        }
      )
    ).toBe(false);
    expect(sends).toBe(0);

    const logs: string[] = [];
    const failed = await notifyRestoreFailure(
      { restoreId: 'r-4', historyId: 'h-4', configId: 'cfg-4', errorMessage: 'boom' },
      {
        loadWebhook: async () => ({
          url: 'https://hooks.example.com/x',
          method: 'POST',
          headersRaw: '',
          bodyTemplate: '',
        }),
        loadBackupName: async () => 'Nightly',
        send: async () => ({ ok: false, error: 'HTTP 500' }),
        logError: (message) => logs.push(message),
      }
    );
    expect(failed).toBe(false);
    expect(logs.join('\n')).toContain('Restore failure webhook failed');
    expect(
      await notifyRestoreFailure(
        { restoreId: 'r-5', historyId: 'h-5', configId: 'cfg-5', errorMessage: 'boom' },
        {
          loadWebhook: async () => {
            throw new Error('settings unreadable');
          },
          logError: (message) => logs.push(message),
        }
      )
    ).toBe(false);
    expect(logs.join('\n')).toContain('Restore failure webhook notify error');
  });
});

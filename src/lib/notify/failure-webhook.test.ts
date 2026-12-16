import { describe, expect, test } from 'bun:test';
import {
  applyWebhookTemplate,
  applyWebhookUrlTemplate,
  buildBackupFailedPayload,
  buildBackupOverduePayload,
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

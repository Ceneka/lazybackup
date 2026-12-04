import { describe, expect, test } from 'bun:test';
import type { BroConfig } from './config';
import {
  disconnectFromHost,
  HOST_DISCONNECT_NOTICE_TIMEOUT_MS,
  notifyHostDisconnect,
  type DisconnectDeps,
} from './disconnect';

function paired(overrides: Partial<BroConfig> = {}): BroConfig {
  return {
    dataDir: '/tmp/unused',
    shareDir: '/tmp/unused/share',
    port: 3789,
    label: 'Friend',
    pollIntervalMs: 45_000,
    hostBaseUrl: 'https://host.example/',
    outboundToken: 'lbpeer_secret',
    localPeerId: 'local',
    remotePeerId: 'remote',
    remoteLabel: 'Host',
    quotaBytes: 1024,
    ageRecipient: null,
    clientId: 'test-client-id-0000000',
    keyBackupConfirmedAt: null,
    hostStoreLimitBytes: null,
    hostAcceptBackups: null,
    hostStoredBytes: 0,




    autostartPrompted: true,
    openUiOnStart: false,
    localApiToken: 't',
    ...overrides,
  } as BroConfig;
}

function recorder(notify: () => Promise<boolean>) {
  const calls: string[] = [];
  const deps: DisconnectDeps = {
    notifyHost: async () => {
      calls.push('notify');
      return notify();
    },
    deleteObjects: async () => {
      calls.push('delete');
      return { count: 2, bytes: 99 };
    },
    clearPairing: (cfg) => {
      calls.push('clear');
      cfg.hostBaseUrl = null;
      cfg.outboundToken = null;
      return cfg;
    },
    saveConfig: () => {
      calls.push('save');
    },
  };
  return { calls, deps };
}

describe('notifyHostDisconnect', () => {
  test('POSTs the disconnect route with the bearer token and a bounded timeout', async () => {
    const seen: Array<{ url: string; method: string; auth: string; hasSignal: boolean; timeoutMs: number }> = [];
    const ok = await notifyHostDisconnect(paired(), async (url, init, options) => {
      seen.push({
        url,
        method: init.method,
        auth: init.headers.Authorization!,
        hasSignal: init.signal instanceof AbortSignal,
        timeoutMs: options.timeoutMs,
      });
      return new Response(null, { status: 200 });
    });

    expect(ok).toBe(true);
    expect(seen).toEqual([
      {
        url: 'https://host.example/api/peers/agent/disconnect',
        method: 'POST',
        auth: 'Bearer lbpeer_secret',
        hasSignal: true,
        timeoutMs: HOST_DISCONNECT_NOTICE_TIMEOUT_MS,
      },
    ]);
  });

  test('is a no-op when not paired', async () => {
    let called = false;
    const ok = await notifyHostDisconnect(
      paired({ hostBaseUrl: null, outboundToken: null }),
      async () => {
        called = true;
        return new Response(null);
      }
    );
    expect(ok).toBe(false);
    expect(called).toBe(false);
  });

  test('returns false on a 401 from the host and on a network error, never throws', async () => {
    expect(
      await notifyHostDisconnect(paired(), async () => new Response(null, { status: 401 }))
    ).toBe(false);
    expect(
      await notifyHostDisconnect(paired(), async () => {
        throw new Error('fetch failed');
      })
    ).toBe(false);
  });
});

describe('disconnectFromHost', () => {
  test('sends the notice first, then deletes objects, clears pairing and saves', async () => {
    const { calls, deps } = recorder(async () => true);
    const removed = await disconnectFromHost(paired(), deps);

    expect(calls).toEqual(['notify', 'delete', 'clear', 'save']);
    expect(removed).toEqual({ count: 2, bytes: 99 });
  });

  test('still deletes and clears when the notice fails', async () => {
    const { calls, deps } = recorder(async () => {
      throw new Error('ECONNREFUSED');
    });
    const cfg = paired();

    const removed = await disconnectFromHost(cfg, deps);

    expect(calls).toEqual(['notify', 'delete', 'clear', 'save']);
    expect(removed.count).toBe(2);
    expect(cfg.hostBaseUrl).toBeNull();
    expect(cfg.outboundToken).toBeNull();
  });
});

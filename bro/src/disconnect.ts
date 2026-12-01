import type { BroConfig } from './config';
import { safeRemoteFetch } from './remote';

/** The notice is best-effort: a slow or dead host must not block a local disconnect. */
export const HOST_DISCONNECT_NOTICE_TIMEOUT_MS = 5_000;

export type HostNoticeSender = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
  options: { timeoutMs: number }
) => Promise<Response>;

/**
 * Tell the host LazyBackup that this friend is disconnecting, so it can mark the
 * connection as "your friend disconnected" instead of a silent stop.
 *
 * Never throws: returns true only when the host answered 2xx. Not paired = no call.
 */
export async function notifyHostDisconnect(
  cfg: BroConfig,
  send: HostNoticeSender = safeRemoteFetch
): Promise<boolean> {
  if (!cfg.hostBaseUrl || !cfg.outboundToken) return false;
  const url = `${cfg.hostBaseUrl.replace(/\/+$/, '')}/api/peers/agent/disconnect`;
  try {
    const res = await send(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.outboundToken}` },
        signal: AbortSignal.timeout(HOST_DISCONNECT_NOTICE_TIMEOUT_MS),
      },
      { timeoutMs: HOST_DISCONNECT_NOTICE_TIMEOUT_MS }
    );
    await res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

export type DisconnectDeps = {
  notifyHost: (cfg: BroConfig) => Promise<boolean>;
  deleteObjects: (cfg: BroConfig) => Promise<{ count: number; bytes: number }>;
  clearPairing: (cfg: BroConfig) => BroConfig;
  saveConfig: (cfg: BroConfig) => void;
};

/**
 * Disconnect from the host: send the notice first (best-effort), then delete the
 * stored objects, clear the pairing and persist. The notice result never blocks
 * the local cleanup.
 */
export async function disconnectFromHost(
  cfg: BroConfig,
  deps: DisconnectDeps
): Promise<{ count: number; bytes: number }> {
  await deps.notifyHost(cfg).catch(() => false);
  const removed = await deps.deleteObjects(cfg);
  deps.clearPairing(cfg);
  deps.saveConfig(cfg);
  return removed;
}

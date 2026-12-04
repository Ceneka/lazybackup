import fs from 'fs';
import path from 'path';
import pkg from '../package.json';
import uiHtml from './ui/index.html' with { type: 'text' };
import {
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
} from './autostart';
import type { BroConfig } from './config';
import {
  isAutostartLaunch,
  loadConfig,
  objectsDir,
  resolveDataDir,
  saveConfig,
  shouldOpenUiOnStart,
} from './config';
import {
  injectLocalApiToken,
  publicConfig,
  validateLocalControlRequest,
} from './control';
import { disconnectFromHost, notifyHostDisconnect } from './disconnect';
import { closeDb, deleteAllObjects, getDb, listObjects } from './db';
import { statusDiskFreeBytes } from './disk';
import { isDesktopMode, writeDesktopEvent } from './desktop';
import { listFolderSuggestions, prepareShareDir, shareDirChangeError } from './folders';
import {
  alreadyRunningMessage,
  isAddressInUseError,
  isPortInUse,
  loopbackUrl,
  mayUseAnyFreePort,
  portInUseMessage,
  probeRunningLazyBro,
  type RunningLazyBro,
} from './listen';
import {
  acquireDataDirLock,
  lockedMessage,
  releaseLockOnExit,
  type LockHandle,
} from './lock';
import { logFilePath, startFileLog } from './log';
import { openUrlInBrowser } from './open-url';
import { acceptInvite, clearPairing } from './pair';
import { scheduleQuit } from './quit';
import { sweepPartialFiles } from './stream';
import { setTransferLimitKBps, TRANSFER_KBPS_MAX } from './throttle';
import { getSyncStatus, requestSyncNow, startSyncLoop, syncOnce } from './sync';
import { handleOwnApi } from './own/api';
import { createOwnService, defaultPartBytes } from './own/service';
import {
  createUpdateChecker,
  fetchLatestVersion,
  isUpdateCheckEnabled,
} from './update-check';

const NAME_REQUIRED_MESSAGE = "Please add your name so your friend knows it's you.";
const INVITE_REQUIRED_MESSAGE =
  'Paste the invite your friend sent you — it starts with lb1.';
const UNPAIR_CONFIRM_MESSAGE = 'Confirm that you want to disconnect.';

// Before loadConfig so a corrupt config.json still leaves a trace in the log.
startFileLog(resolveDataDir());
let cfg: BroConfig = loadConfig();
setTransferLimitKBps(cfg.maxTransferKBps);
// One agent per data dir: the sqlite file and the objects dir need a single writer.
const dataLock = await takeDataDirLock(cfg.dataDir);
// Desktop mode moves to a free port when the default is busy; a pinned LAZYBRO_PORT never moves.
const mayMovePort = mayUseAnyFreePort(isDesktopMode());
if (!mayMovePort && (await isPortInUse(cfg.port))) {
  await exitPortInUse(cfg.port);
}
getDb(cfg);
// A crash mid-download leaves *.partial-* files behind forever; clear them.
const swept = await sweepPartialFiles(objectsDir(cfg)).catch(() => 0);
if (swept > 0) console.log(`[lazybro] removed ${swept} unfinished download(s)`);
const own = createOwnService({
  db: getDb(cfg),
  getCfg,
  isRevoked: () => getSyncStatus(getCfg()).authRevoked,
  partBytes: defaultPartBytes(),
});

// Embedded at build time: `bun build --compile` does not ship loose files, so a
// runtime readFileSync next to import.meta.dir crashes the released binary.
// Bun types `.html` imports as an HTMLBundle; `type: "text"` yields a string.
const uiHtmlTemplate = uiHtml as unknown as string;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getCfg(): BroConfig {
  return cfg;
}

const updateChecker = createUpdateChecker({
  current: pkg.version,
  enabled: isUpdateCheckEnabled(),
  fetchLatest: () => fetchLatestVersion(),
});

function friendlyError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

/**
 * A second launch (double-click, login item) while LazyBro already runs: bring
 * its page up in the browser and exit. Autostart launches stay quiet. Desktop
 * mode never opens a browser; the shell gets the running instance's URL and token
 * on stdout instead.
 */
async function exitAlreadyRunning(running: RunningLazyBro): Promise<never> {
  if (isDesktopMode()) {
    await writeDesktopEvent({ event: 'already-running', url: running.url, token: running.token });
  }
  console.log(`LazyBro is already running at ${running.url}`);
  if (!isDesktopMode() && !isAutostartLaunch()) openUrlInBrowser(running.url);
  process.exit(0);
}

/** Another process holds this data dir and does not answer: stop without touching it. */
async function exitLocked(dataDir: string, pid: number): Promise<never> {
  if (isDesktopMode()) await writeDesktopEvent({ event: 'locked', pid });
  console.log(lockedMessage(pid, dataDir));
  process.exit(0);
}

/** The port belongs to a running LazyBro (attach to it) or to something else (stop). */
async function exitPortInUse(port: number): Promise<never> {
  const running = await probeRunningLazyBro(loopbackUrl(port));
  if (running) return exitAlreadyRunning(running);
  if (isDesktopMode()) await writeDesktopEvent({ event: 'port-in-use', port });
  console.log(portInUseMessage(port));
  process.exit(0);
}

/** Takes the data dir's lock, or attaches to the LazyBro that already holds it. */
async function takeDataDirLock(dataDir: string): Promise<LockHandle> {
  const outcome = await acquireDataDirLock(dataDir);
  if (outcome.kind === 'running') return exitAlreadyRunning(outcome.running);
  if (outcome.kind === 'locked') return exitLocked(dataDir, outcome.pid);
  releaseLockOnExit(outcome.handle);
  return outcome.handle;
}

function serveOn(port: number) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const isApi = url.pathname.startsWith('/api/');
      // srv.port is the port actually bound, which differs from cfg.port after a fallback.
      const control = validateLocalControlRequest(req, srv.port ?? cfg.port, cfg.localApiToken, {
        api: isApi,
      });
      if (!control.ok) return json({ error: control.error }, control.status);

      if (isApi && url.pathname.startsWith('/api/own/')) {
        const ownResponse = await handleOwnApi(req, url, own);
        if (ownResponse) return ownResponse;
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return new Response(injectLocalApiToken(uiHtmlTemplate, cfg.localApiToken), {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy':
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          },
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        return json({
          version: pkg.version,
          logPath: logFilePath(cfg.dataDir),
          config: publicConfig(cfg),
          sync: getSyncStatus(cfg),
          objects: listObjects(cfg),
          autostart: getAutostartStatus(),
          desktop: isDesktopMode(),
          diskFreeBytes: await statusDiskFreeBytes(cfg.shareDir),
          update: updateChecker.status(),
          own: own.summary(),
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/folders') {
        return json({
          shareDir: cfg.shareDir,
          folders: await listFolderSuggestions(cfg),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/config') {
        try {
          const body = (await req.json()) as {
            shareDir?: string;
            label?: string;
            maxTransferKBps?: number;
            onboardingDone?: boolean;
          };
          const nextShareDir = body.shareDir?.trim();
          const nextLabel = body.label?.trim();
          if (body.label !== undefined && !nextLabel) {
            return json({ error: NAME_REQUIRED_MESSAGE }, 400);
          }
          if (body.onboardingDone !== undefined && typeof body.onboardingDone !== 'boolean') {
            return json({ error: 'onboardingDone must be true or false' }, 400);
          }
          if (
            body.maxTransferKBps !== undefined &&
            (!Number.isSafeInteger(body.maxTransferKBps) ||
              body.maxTransferKBps < 0 ||
              body.maxTransferKBps > TRANSFER_KBPS_MAX)
          ) {
            return json(
              { error: `Speed limit must be a whole number from 0 to ${TRANSFER_KBPS_MAX} KB/s` },
              400
            );
          }
          let preparedShareDir: string | null = null;
          if (nextShareDir) {
            const locked = shareDirChangeError(
              cfg.shareDir,
              nextShareDir,
              listObjects(cfg).length
            );
            if (locked) return json({ error: locked }, 409);
            const prepared = await prepareShareDir(nextShareDir);
            if (!prepared.ok) return json({ error: prepared.error }, 400);
            preparedShareDir = prepared.path;
          }

          if (preparedShareDir) {
            cfg.shareDir = preparedShareDir;
            fs.mkdirSync(path.join(cfg.shareDir, 'objects'), { recursive: true });
          }
          if (nextLabel) cfg.label = nextLabel.slice(0, 80);
          if (body.maxTransferKBps !== undefined) {
            cfg.maxTransferKBps = body.maxTransferKBps;
            setTransferLimitKBps(cfg.maxTransferKBps);
          }
          if (body.onboardingDone !== undefined) {
            cfg.onboardingDone = body.onboardingDone;
          }
          saveConfig(cfg);
          return json({ ok: true, config: publicConfig(cfg) });
        } catch (e) {
          return json({ error: friendlyError(e, 'Config failed') }, 400);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/pair') {
        try {
          const body = (await req.json()) as { inviteCode?: string; label?: string };
          const name = body.label?.trim();
          if (!name) return json({ error: NAME_REQUIRED_MESSAGE }, 400);
          if (!body.inviteCode?.trim()) {
            return json({ error: INVITE_REQUIRED_MESSAGE }, 400);
          }
          cfg = await acceptInvite(cfg, body.inviteCode.trim(), name);
          await syncOnce(cfg);
          return json({ ok: true, remoteLabel: cfg.remoteLabel });
        } catch (e) {
          return json({ error: friendlyError(e, 'Pairing failed') }, 400);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/unpair') {
        try {
          const body = (await req.json()) as { confirm?: boolean; deleteMyBackups?: boolean };
          if (body.confirm !== true) {
            return json({ error: UNPAIR_CONFIRM_MESSAGE }, 400);
          }
          if (body.deleteMyBackups === true) {
            // Remove the own backups from the host first: if that fails we stay
            // connected, so nothing is orphaned on the friend's disk.
            try {
              await own.deleteAllRemote();
            } catch (error) {
              return json(
                {
                  error: `Could not delete your backups on your friend's LazyBackup, so you are still connected (${friendlyError(error, 'try again')}).`,
                },
                409
              );
            }
            own.clearCatalog();
          }
          const removed = await disconnectFromHost(cfg, {
            notifyHost: (current) => notifyHostDisconnect(current),
            deleteObjects: deleteAllObjects,
            clearPairing,
            saveConfig,
          });
          return json({
            ok: true,
            removedObjects: removed.count,
            freedBytes: removed.bytes,
            config: publicConfig(cfg),
          });
        } catch (e) {
          return json({ error: friendlyError(e, 'Disconnect failed') }, 400);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/sync') {
        requestSyncNow();
        const status = await syncOnce(cfg);
        return json({ ok: true, sync: status });
      }

      if (req.method === 'POST' && url.pathname === '/api/autostart') {
        try {
          const body = (await req.json()) as { enabled?: boolean; prompted?: boolean };
          if (body.prompted || body.enabled !== undefined) {
            cfg.autostartPrompted = true;
            saveConfig(cfg);
          }
          let status = getAutostartStatus();
          if (body.enabled === true) {
            status = enableAutostart(cfg);
          } else if (body.enabled === false && body.prompted !== true) {
            status = disableAutostart();
          }
          return json({ ok: true, autostart: status });
        } catch (e) {
          return json({ error: friendlyError(e, 'Autostart failed') }, 400);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/quit') {
        // Answer first; the timer stops the server after the response is sent.
        scheduleQuit({
          stop: () => {
            updateChecker.stop();
            srv.stop();
            closeDb();
          },
          exit: (code) => process.exit(code),
        });
        return json({ ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        return json({ ok: true });
      }

      return json({ error: 'Not found' }, 404);
    },
  });
}

const server = await (async () => {
  try {
    return serveOn(cfg.port);
  } catch (error) {
    if (!isAddressInUseError(error)) throw error;
    if (!mayMovePort) return exitPortInUse(cfg.port);
    console.log(`[lazybro] port ${cfg.port} is busy; listening on a free port instead`);
    return serveOn(0);
  }
})();

startSyncLoop(cfg, getCfg);
await own.start();

const url = `http://127.0.0.1:${server.port}`;
dataLock.setUrl(url);
console.log(`LazyBro listening on ${url}`);
updateChecker.start();
if (isDesktopMode()) {
  // Protocol line for the tray shell; never sent through console (see desktop.ts).
  await writeDesktopEvent({ event: 'ready', url, token: cfg.localApiToken });
} else if (shouldOpenUiOnStart(cfg.openUiOnStart)) {
  openUrlInBrowser(url);
}

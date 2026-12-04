import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { clampTransferKBps } from './throttle';
import { migrateLegacyIdentity } from './own/identity';

/**
 * A folder removed from this app while its copies were kept on the host. Recovery
 * can re-adopt it; until then nothing else refers to it.
 */
export type OwnKeptFolder = { id: string; label: string; sourcePath: string; keptAt: string };

export type BroConfig = {
  dataDir: string;
  shareDir: string;
  port: number;
  label: string;
  pollIntervalMs: number;
  /** Shared cap on upload + download speed in KB/s (1 MB/s = 1024). 0 = unlimited. */
  maxTransferKBps: number;
  /** Host LazyBackup base URL after pairing */
  hostBaseUrl: string | null;
  outboundToken: string | null;
  /** Our peer id on the host */
  localPeerId: string | null;
  remotePeerId: string | null;
  remoteLabel: string | null;
  quotaBytes: number;
  /**
   * Own-backup age public recipient. The secret key lives in identity.txt.
   * Null until the key is first created.
   */
  ageRecipient: string | null;
  /** Random id, created once. Lets the host re-attach a re-pair to the same namespace. */
  clientId: string;
  /** Set once the friend confirms a copy of their LazyBro key. Backups need it. */
  keyBackupConfirmedAt: string | null;
  /** Host-reported store numbers, refreshed from ping and work replies. */
  hostStoreLimitBytes: number | null;
  hostAcceptBackups: boolean | null;
  hostStoredBytes: number;
  /**
   * Prototype field. Read once on startup, migrated into an own folder, then
   * cleared. Never written by new code.
   */
  folderBackupPath?: string | null;
  autostartPrompted: boolean;
  /**
   * False after a fresh pair until the guided first-run flow finishes. Missing in
   * older configs: see onboardingDoneFromLoaded.
   */
  onboardingDone: boolean;
  openUiOnStart: boolean;
  /** Random bearer used only by the loopback UI/control API. */
  localApiToken: string;
  /** Own folders removed locally with their host copies kept (see own deleteFolder). */
  ownKeptFolders?: OwnKeptFolder[];
};

const DEFAULTS: BroConfig = {
  dataDir: '',
  shareDir: '',
  port: 3789,
  // No product-name default: the friend must enter a person's name (B13).
  label: '',
  pollIntervalMs: 45_000,
  maxTransferKBps: 0,
  hostBaseUrl: null,
  outboundToken: null,
  localPeerId: null,
  remotePeerId: null,
  remoteLabel: null,
  quotaBytes: 0,
  ageRecipient: null,
  clientId: '',
  keyBackupConfirmedAt: null,
  hostStoreLimitBytes: null,
  hostAcceptBackups: null,
  hostStoredBytes: 0,
  autostartPrompted: false,
  onboardingDone: false,
  openUiOnStart: true,
  localApiToken: '',
  ownKeptFolders: [],
};

export function defaultDataDirFor(
  platform: NodeJS.Platform | string,
  home: string,
  env: { APPDATA?: string } = {},
  exists: (p: string) => boolean = fs.existsSync
): string {
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'LazyBro');
  }
  if (platform === 'darwin') {
    const next = path.join(home, 'Library', 'Application Support', 'LazyBro');
    const legacy = path.join(home, '.local', 'share', 'lazybro');
    if (!exists(next) && exists(legacy)) return legacy;
    return next;
  }
  return path.join(home, '.local', 'share', 'lazybro');
}

function defaultDataDir(): string {
  return defaultDataDirFor(
    process.platform,
    os.homedir(),
    { APPDATA: process.env.APPDATA },
    fs.existsSync
  );
}

/** Autostart wrappers set LAZYBRO_AUTOSTART=1 so login launch stays headless. */
export function isAutostartLaunch(
  env: { LAZYBRO_AUTOSTART?: string } = {
    LAZYBRO_AUTOSTART: process.env.LAZYBRO_AUTOSTART,
  }
): boolean {
  return env.LAZYBRO_AUTOSTART === '1';
}

export function shouldOpenUiOnStart(
  openUiOnStart: boolean,
  env: { LAZYBRO_AUTOSTART?: string } = {
    LAZYBRO_AUTOSTART: process.env.LAZYBRO_AUTOSTART,
  }
): boolean {
  if (isAutostartLaunch(env)) return false;
  return openUiOnStart;
}

export function configPath(dataDir: string): string {
  return path.join(dataDir, 'config.json');
}

/** Where config.json and the log live; resolvable before the config is read. */
export function resolveDataDir(): string {
  return process.env.LAZYBRO_DATA_DIR || defaultDataDir();
}

/**
 * Existing paired installs predate the guided flow, so a config that is paired
 * but has no `onboardingDone` counts as done. Unpaired configs start at false.
 */
export function onboardingDoneFromLoaded(loaded: Partial<BroConfig>): boolean {
  if (typeof loaded.onboardingDone === 'boolean') return loaded.onboardingDone;
  return Boolean(loaded.hostBaseUrl);
}

/** Keys the prototype wrote that now live elsewhere. Removed on load. */
const RETIRED_CONFIG_KEYS = ['folderBackupIntervalMs', 'lastFolderBackupAt'] as const;

export function newClientId(): string {
  return randomBytes(32).toString('base64url');
}

function sanitizeKeptFolders(value: unknown): OwnKeptFolder[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((row): row is OwnKeptFolder => {
      if (!row || typeof row !== 'object') return false;
      const r = row as Record<string, unknown>;
      return (
        typeof r.id === 'string' &&
        typeof r.label === 'string' &&
        typeof r.sourcePath === 'string' &&
        typeof r.keptAt === 'string'
      );
    })
    .slice(0, 200);
}

export function loadConfig(): BroConfig {
  const dataDir = resolveDataDir();
  const cfgFile = configPath(dataDir);
  let loaded: Partial<BroConfig> & Record<string, unknown> = {};
  if (fs.existsSync(cfgFile)) {
    loaded = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Partial<BroConfig> &
      Record<string, unknown>;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // The age secret used to live in config.json. Move it to identity.txt before
  // anything else is written, so the key is never dropped on the way.
  // If the move fails the secret stays in config.json, so it is never lost.
  const legacySecret = loaded.ageIdentity;
  let keepLegacySecret = false;
  if (typeof legacySecret === 'string' && legacySecret.trim()) {
    try {
      keepLegacySecret = !migrateLegacyIdentity(dataDir, legacySecret);
    } catch (error) {
      keepLegacySecret = true;
      console.error(`[lazybro] could not move the old key out of config.json: ${String(error)}`);
    }
  }
  const { ageIdentity: _dropped, ...withoutSecret } = loaded;
  void _dropped;
  const rest: Record<string, unknown> = { ...withoutSecret };
  if (keepLegacySecret) rest.ageIdentity = legacySecret;
  for (const key of RETIRED_CONFIG_KEYS) delete rest[key];
  const shareDir =
    loaded.shareDir ||
    process.env.LAZYBRO_SHARE_DIR ||
    path.join(dataDir, 'share');
  const cfg: BroConfig = {
    ...DEFAULTS,
    ...(rest as Partial<BroConfig>),
    maxTransferKBps: clampTransferKBps(loaded.maxTransferKBps),
    onboardingDone: onboardingDoneFromLoaded(loaded),
    clientId:
      typeof loaded.clientId === 'string' && loaded.clientId.length >= 16
        ? loaded.clientId
        : newClientId(),
    keyBackupConfirmedAt:
      typeof loaded.keyBackupConfirmedAt === 'string' ? loaded.keyBackupConfirmedAt : null,
    ownKeptFolders: sanitizeKeptFolders(loaded.ownKeptFolders),
    hostStoreLimitBytes:
      typeof loaded.hostStoreLimitBytes === 'number' ? loaded.hostStoreLimitBytes : null,
    hostAcceptBackups:
      typeof loaded.hostAcceptBackups === 'boolean' ? loaded.hostAcceptBackups : null,
    hostStoredBytes:
      typeof loaded.hostStoredBytes === 'number' && Number.isFinite(loaded.hostStoredBytes)
        ? loaded.hostStoredBytes
        : 0,
    dataDir,
    shareDir,
    port: Number(process.env.LAZYBRO_PORT || loaded.port || DEFAULTS.port),
    localApiToken:
      typeof loaded.localApiToken === 'string' && loaded.localApiToken.length >= 32
        ? loaded.localApiToken
        : randomBytes(32).toString('base64url'),
  };
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(cfg.dataDir, 0o700);
  fs.mkdirSync(cfg.shareDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(cfg.shareDir, 'objects'), { recursive: true });
  saveConfig(cfg);
  return cfg;
}

/**
 * Writes config.json atomically: a temp file in the same folder, fsynced, then
 * renamed over the old file. A crash leaves either the old or the new config.
 */
export function saveConfig(cfg: BroConfig): void {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(cfg.dataDir, 0o700);
  const file = configPath(cfg.dataDir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(cfg, null, 2));
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // Windows can refuse a rename over a file another process has open; fall back to unlink + rename.
      if (process.platform !== 'win32') throw error;
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
    }
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

export function objectsDir(cfg: BroConfig): string {
  return path.join(cfg.shareDir, 'objects');
}

export function dbPath(cfg: BroConfig): string {
  return path.join(cfg.dataDir, 'lazybro.sqlite');
}

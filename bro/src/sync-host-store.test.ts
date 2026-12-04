import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loadConfig, saveConfig, type BroConfig } from './config';
import { applyHostStoreFields } from './sync';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function cfgInTemp(): Promise<BroConfig> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-hostfields-'));
  dirs.push(dir);
  process.env.LAZYBRO_DATA_DIR = dir;
  return loadConfig();
}

describe('host store numbers from ping and work replies', () => {
  test('captures the store limit, backup switch and stored bytes, and saves only on change', async () => {
    const cfg = await cfgInTemp();
    expect(cfg.hostStoreLimitBytes).toBeNull();

    expect(applyHostStoreFields(cfg, { storeLimitBytes: 5000, acceptBackups: false, storedBytes: 123 })).toBe(true);
    expect(cfg.hostStoreLimitBytes).toBe(5000);
    expect(cfg.hostAcceptBackups).toBe(false);
    expect(cfg.hostStoredBytes).toBe(123);

    // Same numbers again: nothing to save.
    expect(applyHostStoreFields(cfg, { storeLimitBytes: 5000, acceptBackups: false, storedBytes: 123 })).toBe(false);
  });

  test('ignores replies without the fields and bad types', async () => {
    const cfg = await cfgInTemp();
    expect(applyHostStoreFields(cfg, { pulls: [] })).toBe(false);
    expect(applyHostStoreFields(cfg, { storedBytes: -4, acceptBackups: 'yes' })).toBe(false);
    expect(cfg.hostStoredBytes).toBe(0);
    expect(cfg.hostAcceptBackups).toBeNull();
  });

  test('persists to config.json so a restart keeps the numbers', async () => {
    const cfg = await cfgInTemp();
    applyHostStoreFields(cfg, { storeLimitBytes: 777, acceptBackups: true, storedBytes: 9 });
    const reloaded = loadConfig();
    expect(reloaded.hostStoreLimitBytes).toBe(777);
    expect(reloaded.hostAcceptBackups).toBe(true);
    expect(reloaded.hostStoredBytes).toBe(9);
    saveConfig(reloaded);
  });
});

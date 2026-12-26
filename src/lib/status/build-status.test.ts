import { describe, expect, test } from 'bun:test';
import {
  buildStatusChecks,
  summarizeStatusChecks,
  type StatusSnapshot,
} from './build-status';

function baseSnapshot(over: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    auth: {
      authEnabled: true,
      authSetupCompleted: true,
      hasPassword: true,
      passkeyCount: 0,
      ...over.auth,
    },
    encryption: {
      configured: false,
      needsExportAck: false,
      encryptionInUse: false,
      keyCount: 0,
      recoveryRecipientCount: 0,
      activeKeyExportAcknowledged: false,
      compromisedKeyCount: 0,
      ...over.encryption,
    },
    instanceBackup: {
      configCount: 0,
      enabledCount: 0,
      withPassphraseCount: 0,
      lastSuccessAgeDays: null,
      ...over.instanceBackup,
    },
    notifications: {
      failureWebhookConfigured: false,
      ...over.notifications,
    },
    apiTokens: {
      activeCount: 0,
      remoteExecCount: 0,
      ...over.apiTokens,
    },
    backups: {
      total: 0,
      enabled: 0,
      encryptedOrPeerCount: 0,
      failedLast24h: 0,
      overdueSchedules: [],
      ...over.backups,
    },
    restores: {
      lastSuccessAgeDays: null,
      ...over.restores,
    },
    servers: {
      total: 0,
      passwordOnlyCount: 0,
      ...over.servers,
    },
    cookieSecure: false,
    ...over,
  };
}

describe('buildStatusChecks - deduplicated storage verification', () => {
  test('is hidden without dedup configs', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        dedupVerify: {
          dedupConfigCount: 0,
          problemConfigs: [],
          uncheckedConfigs: [],
          schedulingOff: true,
        },
      })
    );
    expect(checks.some((c) => c.id.startsWith('dedup-verify'))).toBe(false);
  });

  test('fails when the latest finished check has problems (names + link)', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        dedupVerify: {
          dedupConfigCount: 2,
          problemConfigs: [{ id: 'cfg-1', name: 'Nightly DB' }],
          uncheckedConfigs: [],
          schedulingOff: false,
        },
      })
    );
    const row = checks.find((c) => c.id === 'dedup-verify-problems');
    expect(row?.severity).toBe('critical');
    expect(row?.detail).toContain('Nightly DB');
    expect(row?.href).toBe('/backups/cfg-1');
    expect(summarizeStatusChecks(checks).overall).toBe('critical');
  });

  test('warns when an old dedup config was never checked and scheduling is off', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        dedupVerify: {
          dedupConfigCount: 1,
          problemConfigs: [],
          uncheckedConfigs: [{ id: 'cfg-1', name: 'Old backup' }],
          schedulingOff: true,
        },
      })
    );
    const row = checks.find((c) => c.id === 'dedup-verify-never');
    expect(row?.severity).toBe('warn');
    expect(row?.detail).toContain('Old backup');
  });

  test('ok otherwise (scheduling on or already checked)', () => {
    const schedulingOn = buildStatusChecks(
      baseSnapshot({
        dedupVerify: {
          dedupConfigCount: 1,
          problemConfigs: [],
          uncheckedConfigs: [{ id: 'cfg-1', name: 'Old backup' }],
          schedulingOff: false,
        },
      })
    );
    expect(schedulingOn.some((c) => c.id === 'dedup-verify-ok' && c.severity === 'ok')).toBe(true);

    const checked = buildStatusChecks(
      baseSnapshot({
        dedupVerify: {
          dedupConfigCount: 1,
          problemConfigs: [],
          uncheckedConfigs: [],
          schedulingOff: true,
        },
      })
    );
    expect(checked.some((c) => c.id === 'dedup-verify-ok' && c.severity === 'ok')).toBe(true);
  });
});

describe('buildStatusChecks', () => {
  test('flags unlocked dashboard as critical', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        auth: {
          authEnabled: false,
          authSetupCompleted: false,
          hasPassword: false,
          passkeyCount: 0,
        },
      })
    );
    expect(checks.some((c) => c.id === 'auth-open' && c.severity === 'critical')).toBe(
      true
    );
    expect(summarizeStatusChecks(checks).overall).toBe('critical');
  });

  test('warns when instance backup missing', () => {
    const checks = buildStatusChecks(baseSnapshot());
    expect(checks.some((c) => c.id === 'instance-backup-missing')).toBe(true);
  });

  test('warns on encryption export ack when in use', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        encryption: {
          configured: true,
          needsExportAck: true,
          encryptionInUse: true,
          keyCount: 1,
          recoveryRecipientCount: 0,
          activeKeyExportAcknowledged: false,
          compromisedKeyCount: 0,
        },
      })
    );
    expect(checks.some((c) => c.id === 'encryption-export')).toBe(true);
    expect(checks.some((c) => c.id === 'encryption-recovery')).toBe(true);
  });

  test('ok when instance backup recent', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        instanceBackup: {
          configCount: 1,
          enabledCount: 1,
          withPassphraseCount: 1,
          lastSuccessAgeDays: 1,
        },
      })
    );
    expect(checks.some((c) => c.id === 'instance-backup-ok')).toBe(true);
    expect(checks.some((c) => c.id === 'instance-backup-passphrase-ok')).toBe(true);
  });

  test('warns password-only servers', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        servers: { total: 2, passwordOnlyCount: 1 },
      })
    );
    expect(checks.some((c) => c.id === 'servers-password-only')).toBe(true);
  });

  test('warns overdue schedules and caps names', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        backups: {
          total: 6,
          enabled: 6,
          encryptedOrPeerCount: 0,
          failedLast24h: 0,
          overdueSchedules: [
            { id: '1', name: 'Daily DB' },
            { id: '2', name: 'Path' },
            { id: '3', name: 'Vol' },
            { id: '4', name: 'S3' },
            { id: '5', name: 'Inst' },
            { id: '6', name: 'Extra' },
          ],
        },
      })
    );
    const row = checks.find((c) => c.id === 'schedules-overdue');
    expect(row?.severity).toBe('warn');
    expect(row?.detail).toContain('Daily DB');
    expect(row?.detail).toContain('and 1 more');
    expect(row?.href).toBe('/backups');
    expect(row?.linkLabel).toBe('Review backups');
  });

  test('links a single overdue schedule to that backup', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        backups: {
          total: 1,
          enabled: 1,
          encryptedOrPeerCount: 0,
          failedLast24h: 0,
          overdueSchedules: [{ id: 'job-1', name: 'Nightly' }],
        },
      })
    );
    const row = checks.find((c) => c.id === 'schedules-overdue');
    expect(row?.href).toBe('/backups/job-1');
    expect(row?.linkLabel).toBe('Review backups');
  });

  test('recent failures link to the failed history filter', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        backups: {
          total: 1,
          enabled: 1,
          encryptedOrPeerCount: 0,
          failedLast24h: 2,
          overdueSchedules: [],
        },
      })
    );
    const row = checks.find((c) => c.id === 'backups-failed-24h');
    expect(row?.href).toBe('/history?status=failed');
    expect(row?.linkLabel).toBe('See failures');
  });

  test('warns when backups were never restore-tested', () => {
    const checks = buildStatusChecks(baseSnapshot());
    const row = checks.find((c) => c.id === 'restore-untested');
    expect(row?.severity).toBe('warn');
    expect(row?.detail).toMatch(/scratch path/i);
    // Informational: an untested restore is never a critical failure.
    expect(summarizeStatusChecks(checks).overall).not.toBe('critical');
  });

  test('warns when the last successful restore is old', () => {
    const checks = buildStatusChecks(
      baseSnapshot({ restores: { lastSuccessAgeDays: 120 } })
    );
    const row = checks.find((c) => c.id === 'restore-stale');
    expect(row?.severity).toBe('warn');
    expect(row?.detail).toContain('120 days');
  });

  test('ok when a restore succeeded inside the 90-day window', () => {
    const checks = buildStatusChecks(
      baseSnapshot({ restores: { lastSuccessAgeDays: 89 } })
    );
    expect(checks.some((c) => c.id === 'restore-tested' && c.severity === 'ok')).toBe(
      true
    );
  });

  test('update available is info, not critical', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        update: {
          available: true,
          latest: '0.3.0',
          htmlUrl: 'https://github.com/Ceneka/lazybackup/releases/tag/v0.3.0',
          current: '0.2.0',
        },
      })
    );
    const row = checks.find((c) => c.id === 'app-update');
    expect(row?.severity).toBe('info');
    expect(row?.href).toContain('/releases/tag/v0.3.0');
    expect(summarizeStatusChecks(checks).overall).not.toBe('critical');
  });

  test('high or critical advisory replaces the info update with a critical check', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        update: {
          available: true,
          latest: '0.8.1',
          htmlUrl: 'https://github.com/Ceneka/lazybackup/releases/tag/v0.8.1',
          current: '0.8.0',
          advisories: [
            {
              id: 'LB-2026-001',
              severity: 'high',
              summary: 'Restore path escapes the destination root',
              affected: '<0.8.1',
              fixed: '0.8.1',
              url: 'https://github.com/Ceneka/lazybackup/security/advisories/GHSA-x',
            },
          ],
        },
      })
    );
    const row = checks.find((c) => c.id === 'app-security-advisory');
    expect(row?.severity).toBe('critical');
    expect(row?.detail).toContain('v0.8.0 is affected by Restore path');
    expect(row?.detail).toContain('update to v0.8.1');
    expect(row?.href).toContain('/security/advisories/');
    expect(checks.some((c) => c.id === 'app-update')).toBe(false);
    expect(summarizeStatusChecks(checks).overall).toBe('critical');
  });

  test('low or medium advisories warn instead of failing status', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        update: {
          available: false,
          latest: '0.8.1',
          htmlUrl: null,
          current: '0.8.0',
          advisories: [
            {
              id: 'LB-2026-002',
              severity: 'medium',
              summary: 'Webhook URL leaks into logs',
              affected: '<=0.8.0',
              fixed: '0.8.1',
              url: 'https://example.com/advisory',
            },
          ],
        },
      })
    );
    const row = checks.find((c) => c.id === 'app-security-advisory');
    expect(row?.severity).toBe('warn');
    expect(row?.detail).toContain('Webhook URL leaks into logs');
    expect(summarizeStatusChecks(checks).overall).toBe('warn');
  });

  test('critical when backup storage has under 1 GiB free', () => {
    const GIB = 1024 * 1024 * 1024;
    const checks = buildStatusChecks(
      baseSnapshot({
        disk: {
          storage: { path: '/backups', freeBytes: GIB / 2, totalBytes: 100 * GIB },
          tmp: { path: '/tmp', freeBytes: 50 * GIB, totalBytes: 100 * GIB },
        },
      })
    );
    const row = checks.find((c) => c.id === 'storage-disk-critical');
    expect(row?.severity).toBe('critical');
    expect(row?.detail).toContain('/backups');
    expect(summarizeStatusChecks(checks).overall).toBe('critical');
  });

  test('warns when backup storage is under 10% or 5 GiB free', () => {
    const GIB = 1024 * 1024 * 1024;
    const checks = buildStatusChecks(
      baseSnapshot({
        disk: {
          storage: { path: '/backups', freeBytes: 4 * GIB, totalBytes: 100 * GIB },
          tmp: { path: '/tmp', freeBytes: 50 * GIB, totalBytes: 100 * GIB },
        },
      })
    );
    const row = checks.find((c) => c.id === 'storage-disk-low');
    expect(row?.severity).toBe('warn');
  });

  test('reports ok storage but only warns about tmp when it is tight', () => {
    const GIB = 1024 * 1024 * 1024;
    const checks = buildStatusChecks(
      baseSnapshot({
        disk: {
          storage: { path: '/backups', freeBytes: 50 * GIB, totalBytes: 100 * GIB },
          tmp: { path: '/tmp', freeBytes: GIB / 2, totalBytes: 100 * GIB },
        },
      })
    );
    expect(checks.some((c) => c.id === 'storage-disk-ok')).toBe(true);
    const tmp = checks.find((c) => c.id === 'tmp-disk-low');
    expect(tmp?.severity).toBe('critical');
  });
});

describe('buildStatusChecks - restore tests', () => {
  test('a recent successful restore test satisfies the 90-day restore confidence check', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        restores: { lastSuccessAgeDays: null },
        restoreTests: {
          scheduledConfigs: 1,
          failedConfigs: [],
          unavailableConfigs: [],
          lastSuccessAgeDays: 5,
        },
      })
    );
    expect(checks.some((c) => c.id === 'restore-untested')).toBe(false);
    const ok = checks.find((c) => c.id === 'restore-tested');
    expect(ok?.severity).toBe('ok');
    expect(ok?.detail).toContain('restore test');
    expect(checks.some((c) => c.id === 'restore-test-ok')).toBe(true);
  });

  test('a recent restore test also satisfies a stale manual restore', () => {
    const checks = buildStatusChecks(
      baseSnapshot({
        restores: { lastSuccessAgeDays: 120 },
        restoreTests: {
          scheduledConfigs: 1,
          failedConfigs: [],
          unavailableConfigs: [],
          lastSuccessAgeDays: 3,
        },
      })
    );
    expect(checks.some((c) => c.id === 'restore-stale')).toBe(false);
    expect(checks.find((c) => c.id === 'restore-tested')?.severity).toBe('ok');
  });

  test('warns about failed and unavailable restore tests for scheduled backups', () => {
    const failedChecks = buildStatusChecks(
      baseSnapshot({
        restoreTests: {
          scheduledConfigs: 1,
          failedConfigs: [{ id: 'cfg-1', name: 'Nightly DB', summary: 'Restore test failed: boom' }],
          unavailableConfigs: [],
          lastSuccessAgeDays: null,
        },
      })
    );
    const failed = failedChecks.find((c) => c.id === 'restore-test-failed');
    expect(failed?.severity).toBe('warn');
    expect(failed?.detail).toContain('Nightly DB');
    expect(failed?.detail).toContain('boom');
    expect(failed?.href).toBe('/backups/cfg-1');

    const unavailableChecks = buildStatusChecks(
      baseSnapshot({
        restoreTests: {
          scheduledConfigs: 1,
          failedConfigs: [],
          unavailableConfigs: [
            { id: 'cfg-2', name: 'Weekly DB', reason: 'No Docker engine is available' },
          ],
          lastSuccessAgeDays: null,
        },
      })
    );
    const unavailable = unavailableChecks.find((c) => c.id === 'restore-test-unavailable');
    expect(unavailable?.severity).toBe('warn');
    expect(unavailable?.detail).toContain('Weekly DB');
    expect(unavailable?.detail).toContain('No Docker engine');
  });
});

describe('buildStatusChecks - chunk garbage collection', () => {
  test('warns with the backup, how long and why when cleanup keeps being skipped', () => {
    const skip = {
      id: 'cfg-1',
      name: 'Nightly',
      count: 4,
      since: '2026-08-01T00:00:00.000Z',
      reason: 'cannot read folder private',
    };
    const check = buildStatusChecks(baseSnapshot({ chunkGcSkips: [skip] })).find(
      (c) => c.id === 'dedup-gc-skipped'
    );
    expect(check?.severity).toBe('warn');
    expect(check?.href).toBe('/backups/cfg-1');
    for (const part of ['Nightly', 'last 4 runs', '2026-08-01', 'cannot read folder private']) {
      expect(check?.detail).toContain(part);
    }
    expect(
      buildStatusChecks(baseSnapshot({ chunkGcSkips: [] })).some((c) => c.id === 'dedup-gc-skipped')
    ).toBe(false);
  });
});

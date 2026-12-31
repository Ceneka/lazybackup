import { describe, expect, test } from 'bun:test';
import {
  defaultRestoreTargetMode,
  initialRestoreTarget,
  restoreModeDescription,
  restoreModeLabel,
  restoreNeedsOverwriteConfirm,
  restoreNeedsRetargetConfirm,
  restoreOverwriteConfirmLabel,
  restoreSupportsTargetModes,
  restoreTargetContainerWarning,
  suggestedRestoreDatabaseName,
  suggestedRestoreTargetPath,
} from './restore-defaults';

const at = new Date(2026, 11, 12, 15, 4, 0);

describe('restore target mode defaults', () => {
  test('path backups default to a new location', () => {
    expect(defaultRestoreTargetMode('path')).toBe('new-location');
    expect(restoreSupportsTargetModes('path')).toBe(true);
  });

  test('database backups default to a new database; volume and Git keep their target', () => {
    expect(defaultRestoreTargetMode('database')).toBe('new-location');
    expect(restoreSupportsTargetModes('database')).toBe(true);
    for (const sourceType of ['docker_volume', 'git_repo']) {
      expect(defaultRestoreTargetMode(sourceType)).toBe('in-place');
      expect(restoreSupportsTargetModes(sourceType)).toBe(false);
    }
  });

  test('suggests <source>-restore-<stamp> on the same path', () => {
    expect(suggestedRestoreTargetPath('/srv/app', at)).toBe(
      '/srv/app-restore-20261212-1504'
    );
    // Trailing slashes are collapsed so the suffix is not a sibling directory.
    expect(suggestedRestoreTargetPath('/srv/app/', at)).toBe(
      '/srv/app-restore-20261212-1504'
    );
    expect(suggestedRestoreTargetPath('', at)).toBe('/restore-20261212-1504');
  });

  test('suggests <name>_restore_<yyyymmdd> for a new database', () => {
    expect(suggestedRestoreDatabaseName('app', at)).toBe('app_restore_20261212');
    expect(suggestedRestoreDatabaseName('', at)).toBe('restore_20261212');
  });

  test('keeps the suggested new database name within 63 characters', () => {
    const suggested = suggestedRestoreDatabaseName('a'.repeat(60), at);
    expect(suggested.length).toBeLessThanOrEqual(63);
    expect(suggested.endsWith('_restore_20261212')).toBe(true);
    expect(suggested).not.toBe(`${'a'.repeat(60)}_restore_20261212`);
    expect(
      initialRestoreTarget({
        sourceType: 'database',
        mode: 'new-location',
        originalTarget: 'a'.repeat(60),
        now: at,
      }).length
    ).toBeLessThanOrEqual(63);
  });

  test('initial target follows the selected mode', () => {
    expect(
      initialRestoreTarget({
        sourceType: 'path',
        mode: 'new-location',
        originalTarget: '/srv/app',
        now: at,
      })
    ).toBe('/srv/app-restore-20261212-1504');
    expect(
      initialRestoreTarget({
        sourceType: 'path',
        mode: 'in-place',
        originalTarget: '/srv/app',
        now: at,
      })
    ).toBe('/srv/app');
    expect(
      initialRestoreTarget({
        sourceType: 'database',
        mode: 'new-location',
        originalTarget: 'app',
        now: at,
      })
    ).toBe('app_restore_20261212');
    expect(
      initialRestoreTarget({
        sourceType: 'database',
        mode: 'in-place',
        originalTarget: 'app',
        now: at,
      })
    ).toBe('app');
    // A Git mirror never reuses a path: the operator must choose one.
    expect(
      initialRestoreTarget({
        sourceType: 'git_repo',
        mode: 'in-place',
        originalTarget: '/srv/app',
        now: at,
      })
    ).toBe('');
  });
});

describe('overwrite confirmation', () => {
  test('path in place requires it; a different new location does not', () => {
    const base = { sourceType: 'path', originalTarget: '/srv/app' };
    expect(
      restoreNeedsOverwriteConfirm({
        ...base,
        mode: 'in-place',
        targetName: '/srv/app',
      })
    ).toBe(true);
    expect(
      restoreNeedsOverwriteConfirm({
        ...base,
        mode: 'new-location',
        targetName: '/srv/app-restore-20261212-1504',
      })
    ).toBe(false);
  });

  test('a new location edited back to the original still requires it', () => {
    expect(
      restoreNeedsOverwriteConfirm({
        sourceType: 'path',
        mode: 'new-location',
        targetName: '/srv/app',
        originalTarget: '/srv/app',
      })
    ).toBe(true);
  });

  test('database restore needs it only for the original database; volume and Git always', () => {
    expect(
      restoreNeedsOverwriteConfirm({
        sourceType: 'database',
        mode: 'new-location',
        targetName: 'prod_restore_20261212',
        originalTarget: 'prod',
      })
    ).toBe(false);
    expect(
      restoreNeedsOverwriteConfirm({
        sourceType: 'database',
        mode: 'new-location',
        targetName: 'prod',
        originalTarget: 'prod',
      })
    ).toBe(true);
    expect(
      restoreNeedsOverwriteConfirm({
        sourceType: 'database',
        mode: 'in-place',
        targetName: 'prod',
        originalTarget: 'prod',
      })
    ).toBe(true);
    for (const sourceType of ['docker_volume', 'git_repo']) {
      expect(
        restoreNeedsOverwriteConfirm({
          sourceType,
          mode: 'in-place',
          targetName: 'scratch',
          originalTarget: 'prod',
        })
      ).toBe(true);
    }
  });

  test('the label names the target being overwritten', () => {
    expect(
      restoreOverwriteConfirmLabel({
        sourceType: 'path',
        targetName: '/srv/app',
      })
    ).toContain('“/srv/app”');
    expect(
      restoreOverwriteConfirmLabel({
        sourceType: 'database',
        targetName: 'app_prod',
      })
    ).toContain('database “app_prod”');
    expect(
      restoreOverwriteConfirmLabel({
        sourceType: 'docker_volume',
        targetName: 'data',
      })
    ).toContain('volume “data”');
    // Empty target still produces an explicit sentence, never a silent confirm.
    expect(
      restoreOverwriteConfirmLabel({ sourceType: 'git_repo', targetName: '' })
    ).toMatch(/target directory/i);
  });

  test('mode labels/descriptions distinguish the two choices', () => {
    expect(restoreModeLabel('new-location')).toContain('new location');
    expect(restoreModeLabel('in-place')).toContain('in place');
    expect(restoreModeDescription('new-location')).toMatch(/untouched/i);
    expect(restoreModeDescription('in-place')).toMatch(/over/i);
    expect(restoreModeLabel('new-location', 'database')).toBe(
      'Restore into a new database'
    );
    expect(restoreModeLabel('in-place', 'database')).toContain('original database');
    expect(restoreModeDescription('new-location', 'database')).toMatch(/new database/i);
  });
});

describe('retarget confirmation', () => {
  const base = {
    sourceType: 'path' as const,
    hostChanged: false,
    nameChanged: true,
    mode: 'new-location' as const,
    targetName: '/srv/app-restore-20261212-1504',
    suggestedTarget: '/srv/app-restore-20261212-1504',
  };

  test('generated new folder or database on the same host needs no checkbox', () => {
    expect(restoreNeedsRetargetConfirm(base)).toBe(false);
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        sourceType: 'database',
        targetName: 'app_restore_20261212',
        suggestedTarget: 'app_restore_20261212',
      })
    ).toBe(false);
  });

  test('in-place, a typed path or another host keeps it', () => {
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        mode: 'in-place',
        targetName: '/srv/app',
        nameChanged: false,
      })
    ).toBe(false);
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        mode: 'in-place',
        targetName: '/srv/other',
      })
    ).toBe(true);
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        targetName: '/srv/typed',
      })
    ).toBe(true);
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        hostChanged: true,
      })
    ).toBe(true);
    expect(
      restoreNeedsRetargetConfirm({
        ...base,
        sourceType: 'database',
        connectionChanged: true,
      })
    ).toBe(true);
  });
});

describe('container restore target warning', () => {
  test('warns only inside a container when the target is not on a mounted volume', () => {
    const warning = restoreTargetContainerWarning({
      inContainer: true,
      targetPath: '/source-restore-20261212-1504',
      targetOnMountedVolume: false,
    });
    expect(warning).toContain('inside the LazyBackup container');
    expect(warning).toContain('disappear');
    expect(
      restoreTargetContainerWarning({
        inContainer: true,
        targetPath: '/source-restore-20261212-1504',
        targetOnMountedVolume: true,
      })
    ).toBeNull();
    expect(
      restoreTargetContainerWarning({
        inContainer: true,
        targetPath: '/source-restore-20261212-1504',
        targetOnMountedVolume: null,
      })
    ).toBeNull();
    expect(
      restoreTargetContainerWarning({
        inContainer: false,
        targetPath: '/srv/app-restore-20261212-1504',
        targetOnMountedVolume: false,
      })
    ).toBeNull();
    expect(
      restoreTargetContainerWarning({
        inContainer: true,
        targetPath: '',
        targetOnMountedVolume: false,
      })
    ).toBeNull();
  });
});

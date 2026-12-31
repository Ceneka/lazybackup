import { describe, expect, test } from 'bun:test';
import {
  defaultRestoreTargetMode,
  initialRestoreTarget,
  restoreModeDescription,
  restoreModeLabel,
  restoreNeedsOverwriteConfirm,
  restoreOverwriteConfirmLabel,
  restoreSupportsTargetModes,
  restoreTargetContainerWarning,
  suggestedRestoreTargetPath,
} from './restore-defaults';

const at = new Date(2026, 11, 12, 15, 4, 0);

describe('restore target mode defaults', () => {
  test('path backups default to a new location', () => {
    expect(defaultRestoreTargetMode('path')).toBe('new-location');
    expect(restoreSupportsTargetModes('path')).toBe(true);
  });

  test('database, volume and Git keep their target (no mode choice)', () => {
    for (const sourceType of ['database', 'docker_volume', 'git_repo']) {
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

  test('database, volume and Git always require it', () => {
    for (const sourceType of ['database', 'docker_volume', 'git_repo']) {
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

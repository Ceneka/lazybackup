import { describe, expect, test } from 'bun:test';
import {
  canDownloadBackup,
  canRestoreBackup,
  canRestoreDockerVolumeBackup,
  contentDispositionAttachment,
  downloadBlockedReason,
  downloadFilenameForLocalPath,
  downloadFilenameFromArtifactPath,
  historyActionAvailability,
  INSTANCE_RESTORE_BY_HAND_NOTE,
  restoreBlockedReason,
  restoreEligibilityFromHistory,
} from './restore-eligibility';

describe('canRestoreDockerVolumeBackup', () => {
  test('allows successful local docker volume with artifact', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'docker_volume',
        destinationKind: 'local',
        artifactPath: '/backups/vol.tar.gz',
      })
    ).toBe(true);
  });

  test('defaults missing destinationKind to local', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'docker_volume',
        artifactPath: '/backups/vol.tar.gz',
      })
    ).toBe(true);
  });

  test('blocks remote server destination without key auth', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'docker_volume',
        destinationKind: 'server',
        artifactPath: '/remote/path/vol.tar.gz',
      })
    ).toBe(false);
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'docker_volume',
        destinationKind: 'server',
        artifactPath: '/remote/path/vol.tar.gz',
        destinationAuthType: 'password',
      })
    ).toBe(false);
  });

  test('allows SSH destination with key auth', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'docker_volume',
        destinationKind: 'server',
        artifactPath: '/remote/path/vol.tar.gz',
        destinationAuthType: 'key',
      })
    ).toBe(true);
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/remote/tree',
        destinationAuthType: 'key',
      })
    ).toBe(true);
  });

  test('allows S3 destination with artifact path', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'database',
        destinationKind: 's3',
        artifactPath: 's3://bucket/prefix/app.sql.gz',
      })
    ).toBe(true);
  });

  test('allows successful path tree with local artifact', () => {
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'local',
        artifactPath: '/backups/tree',
      })
    ).toBe(true);
  });

  test('allows successful Git mirror with local artifact', () => {
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'git_repo',
        destinationKind: 'local',
        artifactPath: '/backups/git/app.tar.gz',
      })
    ).toBe(true);
  });

  test('allows path restore from S3 or peer destinations', () => {
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 's3',
        artifactPath: 's3://bucket/prefix/',
      })
    ).toBe(true);
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'peer',
        artifactPath: 'peer://p1/obj.tar.gz.age',
      })
    ).toBe(true);
  });

  test('blocks path restore when SSH dest is password-only', () => {
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/remote/tree',
        destinationAuthType: 'password',
      })
    ).toBe(false);
  });

  test('blocks non-success', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'failed',
        sourceType: 'docker_volume',
        artifactPath: '/backups/vol.tar.gz',
      })
    ).toBe(false);
  });

  test('allows successful database dump with local artifact', () => {
    expect(
      canRestoreDockerVolumeBackup({
        status: 'success',
        sourceType: 'database',
        destinationKind: 'local',
        artifactPath: '/backups/app.sql.gz',
      })
    ).toBe(true);
  });
});

describe('restoreBlockedReason', () => {
  test('explains password-only SSH destination', () => {
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'docker_volume',
        destinationKind: 'server',
        artifactPath: '/x',
        destinationAuthType: 'password',
      })
    ).toMatch(/key authentication|password-only/i);
  });

  test('explains missing dest server for SSH destination', () => {
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/x',
      })
    ).toMatch(/destination server/i);
  });

  test('allows SSH dest with key auth in blocked-reason helper', () => {
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/x',
        destinationAuthType: 'key',
      })
    ).toBeNull();
  });

  test('returns null for instance meta-backups', () => {
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'lazybackup_instance',
        artifactPath: '/x',
      })
    ).toBeNull();
  });

  test('uses database wording for failed database restore', () => {
    expect(
      restoreBlockedReason({
        status: 'failed',
        sourceType: 'database',
        destinationKind: 'local',
        artifactPath: '/x',
      })
    ).toMatch(/database/);
  });

  test('uses path wording for failed path restore', () => {
    expect(
      restoreBlockedReason({
        status: 'failed',
        sourceType: 'path',
        destinationKind: 'local',
        artifactPath: '/x',
      })
    ).toMatch(/path/);
  });

  test('blocks restore when the peer artifact was removed by retention', () => {
    expect(
      canRestoreBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'peer',
        artifactPath: 'peer://p1/obj.tar.gz.age',
        artifactRemoved: true,
      })
    ).toBe(false);
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'peer',
        artifactPath: 'peer://p1/obj.tar.gz.age',
        artifactRemoved: true,
      })
    ).toBe('artifact removed by retention');
    expect(
      restoreBlockedReason({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'local',
        artifactPath: '/backups/x',
        artifactRemoved: true,
        artifactRemovedReason: 'Replaced by a newer run',
      })
    ).toBe('This backup is no longer available: Replaced by a newer run');
  });
});

describe('restoreEligibilityFromHistory', () => {
  test('passes dest server authType through', () => {
    expect(
      restoreEligibilityFromHistory({
        status: 'success',
        artifactPath: '/remote/vol.tar.gz',
        backupConfig: {
          sourceType: 'docker_volume',
          destinationKind: 'server',
          destinationServer: { authType: 'key' },
        },
      })
    ).toEqual({
      status: 'success',
      sourceType: 'docker_volume',
      destinationKind: 'server',
      artifactPath: '/remote/vol.tar.gz',
      artifactRemoved: undefined,
      destinationAuthType: 'key',
    });
  });

  test('prefers the run snapshot over a since-edited live config', () => {
    const snapshot = JSON.stringify({
      version: 1,
      capturedAt: new Date(0).toISOString(),
      sourceKind: 'local',
      sourceType: 'path',
      serverId: null,
      sourceS3ProfileId: null,
      sourceGitRepoId: null,
      sourcePath: '/srv/app',
      dbEngine: null,
      dbName: null,
      volumeName: null,
      destinationKind: 'local',
      destinationServerId: null,
      destinationS3ProfileId: null,
      destinationPeerId: null,
      destinationPath: '/backups/app',
      enableEncryption: false,
      enableVersioning: false,
    });

    const eligibility = restoreEligibilityFromHistory({
      status: 'success',
      artifactPath: '/backups/app',
      configSnapshot: snapshot,
      backupConfig: {
        sourceType: 'database',
        destinationKind: 'server',
        destinationServer: { authType: 'password' },
      },
    });

    expect(eligibility.sourceType).toBe('path');
    expect(eligibility.destinationKind).toBe('local');
    expect(canRestoreBackup(eligibility)).toBe(true);
  });
});

describe('download filename helpers', () => {
  test('takes basename from local, s3, and peer paths', () => {
    expect(downloadFilenameFromArtifactPath('/backups/app.sql.gz')).toBe(
      'app.sql.gz'
    );
    expect(
      downloadFilenameFromArtifactPath('s3://bucket/prefix/vol.tar.gz.age')
    ).toBe('vol.tar.gz.age');
    expect(
      downloadFilenameFromArtifactPath('peer://abc/obj.tar.gz.age')
    ).toBe('obj.tar.gz.age');
  });

  test('strips trailing slashes on directory artifacts', () => {
    expect(downloadFilenameFromArtifactPath('/backups/tree/')).toBe('tree');
  });

  test('adds tar.gz for directories', () => {
    expect(downloadFilenameForLocalPath('/backups/tree', true)).toBe(
      'tree.tar.gz'
    );
    expect(downloadFilenameForLocalPath('/backups/app.tar.gz', false)).toBe(
      'app.tar.gz'
    );
  });

  test('builds Content-Disposition and strips quotes', () => {
    expect(contentDispositionAttachment('app.sql.gz')).toBe(
      'attachment; filename="app.sql.gz"'
    );
    expect(contentDispositionAttachment('weird"name.sql.gz')).toBe(
      'attachment; filename="weirdname.sql.gz"'
    );
  });

  test('canDownloadBackup matches restore eligibility for restorable sources', () => {
    expect(
      canDownloadBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'local',
        artifactPath: '/backups/tree',
      })
    ).toBe(true);
    expect(
      canDownloadBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/remote/tree',
        destinationAuthType: 'password',
      })
    ).toBe(false);
    expect(
      canDownloadBackup({
        status: 'success',
        sourceType: 'path',
        destinationKind: 'server',
        artifactPath: '/remote/tree',
        destinationAuthType: 'key',
      })
    ).toBe(true);
  });

  test('instance archives are downloadable but not restorable', () => {
    const base = {
      status: 'success',
      sourceType: 'lazybackup_instance',
      artifactPath: '/backups/lazybackup-instance.tar.gz.age',
    };
    expect(canDownloadBackup({ ...base, destinationKind: 'local' })).toBe(true);
    expect(
      canDownloadBackup({
        ...base,
        destinationKind: 's3',
        artifactPath: 's3://bucket/instance.tar.gz.age',
      })
    ).toBe(true);
    expect(
      canDownloadBackup({
        ...base,
        destinationKind: 'peer',
        artifactPath: 'peer://p1/instance.tar.gz.age',
      })
    ).toBe(true);
    expect(
      canDownloadBackup({
        ...base,
        destinationKind: 'server',
        artifactPath: '/remote/instance.tar.gz.age',
        destinationAuthType: 'key',
      })
    ).toBe(true);
    expect(
      canDownloadBackup({
        ...base,
        destinationKind: 'server',
        artifactPath: '/remote/instance.tar.gz.age',
        destinationAuthType: 'password',
      })
    ).toBe(false);
    expect(
      canDownloadBackup({ ...base, destinationKind: 'local', status: 'failed' })
    ).toBe(false);
    expect(
      canDownloadBackup({ ...base, destinationKind: 'local', artifactRemoved: true })
    ).toBe(false);

    // Restore must stay manual.
    expect(canRestoreBackup({ ...base, destinationKind: 'local' })).toBe(false);
    expect(
      restoreBlockedReason({ ...base, destinationKind: 'local' })
    ).toBeNull();
  });
});

describe('historyActionAvailability', () => {
  test('instance runs show Download only, with a hand-restore note', () => {
    const actions = historyActionAvailability({
      status: 'success',
      sourceType: 'lazybackup_instance',
      destinationKind: 'local',
      artifactPath: '/backups/_lazybackup/lazybackup-instance.tar.gz.age',
    });
    expect(actions).toEqual({
      canRestore: false,
      canDownload: true,
      canBrowseFiles: false,
      viewBackupFullWidth: false,
      note: INSTANCE_RESTORE_BY_HAND_NOTE,
    });
  });

  test('normal restorable runs show restore, download and browse for paths', () => {
    const actions = historyActionAvailability({
      status: 'success',
      sourceType: 'path',
      destinationKind: 'local',
      artifactPath: '/backups/tree',
    });
    expect(actions.canRestore).toBe(true);
    expect(actions.canDownload).toBe(true);
    expect(actions.canBrowseFiles).toBe(true);
    expect(actions.viewBackupFullWidth).toBe(false);
    expect(actions.note).toBeNull();
  });

  test('blocked normal runs show the restore reason and full-width link', () => {
    const actions = historyActionAvailability({
      status: 'failed',
      sourceType: 'path',
      destinationKind: 'local',
      artifactPath: '/backups/tree',
    });
    expect(actions.canRestore).toBe(false);
    expect(actions.canDownload).toBe(false);
    expect(actions.viewBackupFullWidth).toBe(true);
    expect(actions.note).toMatch(/Only successful path backups/i);
  });

  test('failed instance runs show why download is blocked instead of restore text', () => {
    const actions = historyActionAvailability({
      status: 'failed',
      sourceType: 'lazybackup_instance',
      destinationKind: 'local',
      artifactPath: '/backups/instance.age',
    });
    expect(actions.canRestore).toBe(false);
    expect(actions.canDownload).toBe(false);
    expect(actions.viewBackupFullWidth).toBe(true);
    expect(actions.note).toMatch(/instance/i);
    expect(actions.note).not.toMatch(/restored/i);
  });
});

describe('downloadBlockedReason', () => {
  test('explains why an instance archive download is blocked', () => {
    expect(
      downloadBlockedReason({
        status: 'failed',
        sourceType: 'lazybackup_instance',
        destinationKind: 'local',
        artifactPath: '/x',
      })
    ).toBe('Only successful instance backups can be downloaded.');
    expect(
      downloadBlockedReason({
        status: 'success',
        sourceType: 'lazybackup_instance',
        destinationKind: 'server',
        artifactPath: '/remote/x',
        destinationAuthType: 'password',
      })
    ).toMatch(/key authentication|password-only/i);
    expect(
      downloadBlockedReason({
        status: 'success',
        sourceType: 'lazybackup_instance',
        destinationKind: 'local',
        artifactPath: '/x',
        artifactRemoved: true,
        artifactRemovedReason: 'Replaced by a newer run',
      })
    ).toBe('This backup is no longer available: Replaced by a newer run');
  });

  test('returns null when the download is allowed', () => {
    expect(
      downloadBlockedReason({
        status: 'success',
        sourceType: 'lazybackup_instance',
        destinationKind: 's3',
        artifactPath: 's3://bucket/instance.tar.gz.age',
      })
    ).toBeNull();
  });
});

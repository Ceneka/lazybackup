import { describe, expect, test } from 'bun:test';
import {
  INSTANCE_LOCAL_DESTINATION_WARNING,
  isLocalInstanceBackupDestination,
} from './instance-destination';
import { defaultInstanceBackupFormData } from '@/components/backup-config-form';

describe('instance backup destination warning', () => {
  test('shows only for an instance backup on this host', () => {
    expect(
      isLocalInstanceBackupDestination({
        sourceType: 'lazybackup_instance',
        destinationKind: 'local',
      })
    ).toBe(true);
    expect(
      isLocalInstanceBackupDestination({
        sourceType: 'lazybackup_instance',
        destinationKind: 's3',
      })
    ).toBe(false);
    expect(
      isLocalInstanceBackupDestination({
        sourceType: 'lazybackup_instance',
        destinationKind: 'server',
      })
    ).toBe(false);
    expect(
      isLocalInstanceBackupDestination({
        sourceType: 'path',
        destinationKind: 'local',
      })
    ).toBe(false);
  });

  test('the default recipe is on this host and the text warns about it', () => {
    const data = defaultInstanceBackupFormData();
    expect(data.destinationKind).toBe('local');
    expect(isLocalInstanceBackupDestination(data)).toBe(true);
    expect(INSTANCE_LOCAL_DESTINATION_WARNING.description).toMatch(
      /if this machine dies, this copy dies with it/i
    );
    expect(INSTANCE_LOCAL_DESTINATION_WARNING.description).toMatch(/passphrase/i);
  });
});

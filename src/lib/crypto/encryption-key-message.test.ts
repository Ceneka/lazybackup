import { describe, expect, test } from 'bun:test';
import {
  CREATE_ENCRYPTION_KEY_FIRST,
  missingEncryptionKeyMessage,
} from './encryption-key-message';

describe('missingEncryptionKeyMessage', () => {
  test('uses the shared wording and points to Settings', () => {
    const message = missingEncryptionKeyMessage();
    expect(message).toContain(CREATE_ENCRYPTION_KEY_FIRST);
    expect(message).toContain('Settings → Encryption');
    expect(message).not.toContain('Friend destinations');
  });

  test('mentions friend destinations only for a Bro destination', () => {
    expect(missingEncryptionKeyMessage({ peerDestination: true })).toContain(
      'Friend destinations always encrypt.'
    );
  });
});

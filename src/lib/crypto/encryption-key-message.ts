/** Shared wording when a backup encrypts but the vault has no active key. */
export const CREATE_ENCRYPTION_KEY_FIRST = 'Create an encryption key first';

export const FRIEND_ENCRYPTION_NOTE = 'Friend destinations always encrypt.';

/**
 * Plain-text form for API errors and logs. The UI renders the same sentence
 * with Settings → Encryption as a link.
 */
export function missingEncryptionKeyMessage(options?: {
  peerDestination?: boolean;
}): string {
  const friend = options?.peerDestination ? ` ${FRIEND_ENCRYPTION_NOTE}` : '';
  return `${CREATE_ENCRYPTION_KEY_FIRST} (Settings → Encryption).${friend}`;
}

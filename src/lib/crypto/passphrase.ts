/**
 * One form for every passphrase: no surrounding whitespace, Unicode NFC. The
 * same words typed on another keyboard, or pasted with a newline, must open
 * the archive.
 */
export function normalizePassphrase(passphrase: string): string {
  return passphrase.trim().normalize('NFC');
}

/**
 * Passphrases to try when opening a file, most likely first. Older versions
 * wrapped instance archives with the trimmed value and vault keys with the
 * exact value, both in whatever Unicode form was typed.
 */
export function passphraseCandidates(passphrase: string): string[] {
  const trimmed = passphrase.trim();
  return [
    ...new Set([
      normalizePassphrase(passphrase),
      trimmed,
      passphrase,
      trimmed.normalize('NFD'),
      passphrase.normalize('NFC'),
      passphrase.normalize('NFD'),
    ]),
  ].filter((candidate) => candidate.length > 0);
}

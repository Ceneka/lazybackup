/**
 * Failure classification for restore tests.
 *
 * `failed` means the backup itself did not restore. Everything about the
 * environment (missing image/extension, no Docker disk space, OOM, timeouts)
 * is `unavailable`: the backup is not declared broken.
 */
import { RestoreTestUnavailableError } from './types';

const MISSING_EXTENSION_PATTERNS = [
  /extension\s+"[^"]+"\s+is not available/i,
  /could not open extension control file/i,
];

export function isMissingExtensionMessage(message: string): boolean {
  return MISSING_EXTENSION_PATTERNS.some((pattern) => pattern.test(message));
}

export function isNoSpaceLeftError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (code === 'ENOSPC') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no space left on device/i.test(message);
}

function matchingLine(message: string, test: (line: string) => boolean): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find(test) ?? lines[0] ?? message.trim();
}

export function missingExtensionUnavailableError(
  message: string,
  image?: string | null
): RestoreTestUnavailableError {
  const line = matchingLine(message, isMissingExtensionMessage);
  const target = image ? `the restore-test image ${image}` : 'the restore-test image';
  return new RestoreTestUnavailableError(
    `The dump needs a database extension that is not installed in ${target}: ${line}. Configure a restore test image that includes the extension (restoreTestImage).`,
    { reason: 'missing-extension', details: { image: image ?? null } }
  );
}

export function noSpaceUnavailableError(error: unknown): RestoreTestUnavailableError {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const line = matchingLine(message, (entry) => /no space left on device/i.test(entry));
  return new RestoreTestUnavailableError(
    `The restore test ran out of disk space: ${line}`,
    { reason: 'no-space' }
  );
}

/** Map a thrown error to an `unavailable` error when it is not backup damage. */
export function classifyRestoreTestInfrastructureError(
  error: unknown,
  options: { image?: string | null } = {}
): RestoreTestUnavailableError | null {
  if (error instanceof RestoreTestUnavailableError) return error;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (isMissingExtensionMessage(message)) {
    return missingExtensionUnavailableError(message, options.image);
  }
  if (isNoSpaceLeftError(error)) return noSpaceUnavailableError(error);
  return null;
}

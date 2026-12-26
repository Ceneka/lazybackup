import { AsyncLocalStorage } from 'async_hooks';
import path from 'path';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { isAgeEncryptedPath, openDecryptedFile, stripAgeExtension } from '@/lib/crypto/age';
import { requireDecryptIdentities } from '@/lib/crypto/keys';
import { sha256File, timingSafeEqualHex } from '@/lib/peer/digest';
import { archiveSelfTestKind, createArtifactInspector } from './artifact-inspect';
import { CHANGED_ARTIFACT_PHRASE } from './changed-artifact-text';
import { mapAgeDecryptError, RestoreError } from './restore-errors';
import { verifyArchiveSelfTest } from './verify-artifact';

/**
 * Artifacts that differ from the SHA-256 their run recorded.
 *
 * A backup without versioning reuses one file name. After an instance is
 * recovered from an older copy, its records are older than the files at the
 * destination: a good, newer backup looks exactly like a replaced one. Only the
 * operator can tell, so the restore is refused until they accept the file, and
 * a file that is damaged by itself is refused in any case.
 *
 * The acceptance covers one restore or download and travels in async context,
 * so that no other reader (linked copies, restore tests, Browse files) can
 * inherit it by passing options along.
 */
type Acceptance = { sha256: Set<string>; note: (line: string) => void };
const acceptance = new AsyncLocalStorage<Acceptance>();

/** Run a restore or download that may use a file newer than its record. */
export async function acceptingChangedArtifact<T extends { log: string }>(
  accept: boolean | undefined,
  onLog: ((text: string) => void) | undefined,
  run: () => Promise<T>
): Promise<T> {
  if (!accept) return run();
  const notes: string[] = [];
  const note = (line: string) => {
    notes.push(line);
    onLog?.(`${line}\n`);
  };
  const result = await acceptance.run({ sha256: new Set(), note }, run);
  return notes.length > 0 ? { ...result, log: [...notes, result.log].join('\n') } : result;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The bytes are complete by themselves: accept them, or explain what is unknown. */
function settleChanged(name: string, expected: string, actual: string, checked: string): void {
  const accepted = acceptance.getStore();
  if (!accepted) {
    throw new RestoreError(
      `${name} ${CHANGED_ARTIFACT_PHRASE}, but it is complete (${checked}). ` +
        'Most likely a later run wrote it and this LazyBackup does not know about that run, for example because it was recovered from an older copy of its own data. ' +
        'What nobody can tell from here: when it was made, with which settings, and whether LazyBackup wrote it. ' +
        'To use it anyway, confirm it in the restore dialog, or pass acceptChangedArtifact=true (acceptChanged=1 for a download). ' +
        `Expected sha256 ${expected}, got ${actual}.`,
      { statusCode: 409, code: 'artifact-changed' }
    );
  }
  if (accepted.sha256.has(actual)) return;
  accepted.sha256.add(actual);
  accepted.note(
    `WARNING: ${name} ${CHANGED_ARTIFACT_PHRASE}; it was used because the request accepted a changed file (${checked}; sha256 ${actual}, recorded ${expected})`
  );
}

function refused(name: string, expected: string, actual: string, reason: string): RestoreError {
  return new RestoreError(
    `${name} ${CHANGED_ARTIFACT_PHRASE} and it was not used, because it could not be verified by itself: ${reason} (SHA-256 mismatch: expected ${expected}, got ${actual})`,
    { code: 'artifact-mismatch' }
  );
}

/** Read the whole file and check everything it can prove without the record. */
async function selfCheck(filePath: string, name: string, signal?: AbortSignal): Promise<string> {
  const plainName = isAgeEncryptedPath(name) ? stripAgeExtension(name) : name;
  if (!archiveSelfTestKind(plainName)) {
    throw new Error('this kind of file has no checks of its own');
  }
  if (plainName === name) {
    await verifyArchiveSelfTest(filePath, plainName);
    return 'its archive checks passed';
  }
  const identities = await requireDecryptIdentities();
  let plain;
  try {
    plain = await openDecryptedFile(filePath, identities);
  } catch (error) {
    throw mapAgeDecryptError(error, name);
  }
  const inspector = createArtifactInspector(plainName);
  const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(plain, inspector, discard, { signal });
  await inspector.result();
  return 'it decrypts with a key of this instance and its archive checks passed';
}

/**
 * Check a stored archive against the hash its run recorded. Skipped when none
 * was recorded (legacy rows). `strict` is for Bro Space, where every run has
 * its own object: there a difference can only be damage.
 */
export async function assertRestoreArtifact(
  filePath: string,
  expectedSha256: string | null | undefined,
  options: { artifactPath: string; strict?: boolean; signal?: AbortSignal }
): Promise<void> {
  const expected = expectedSha256?.trim().toLowerCase();
  if (!expected) return;
  const actual = await sha256File(filePath, { signal: options.signal });
  if (timingSafeEqualHex(actual, expected)) return;
  if (options.strict) {
    throw new Error(`restore artifact SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
  const name = path.posix.basename(options.artifactPath);
  if (acceptance.getStore()?.sha256.has(actual)) return;
  let checked: string;
  try {
    checked = await selfCheck(filePath, name, options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    throw refused(name, expected, actual, describe(error));
  }
  settleChanged(name, expected, actual, checked);
}

/**
 * The same decision for a deduplicated run, whose record is the hash of its
 * manifest. `parse` rejects a damaged manifest here; the chunks are hashed
 * against the manifest while they are restored, before the target is touched.
 */
export function settleChangedManifest(
  artifactPath: string,
  expected: string,
  actual: string,
  parse: () => unknown
): void {
  const name = path.posix.basename(artifactPath);
  try {
    parse();
  } catch {
    throw refused(name, expected, actual, 'chunk manifest integrity check failed');
  }
  settleChanged(name, expected, actual, 'its manifest is valid and every chunk is checked while restoring');
}

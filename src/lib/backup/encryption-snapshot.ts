import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { requireEncryptRecipients } from '@/lib/crypto/keys';
import { recipientSetFingerprint } from '@/lib/crypto/recipient-fingerprint';
import { eq } from 'drizzle-orm';
import {
  snapshotEncryptsWithAge,
  type RestoreConfigSnapshot,
} from './restore-snapshot';

/**
 * Add or remove the encryption-recipient fingerprint on a run snapshot. Only
 * runs that encrypt with the age vault carry it; an inherited fingerprint is
 * dropped when the run does not encrypt (e.g. a linked copy of an encrypted
 * parent landing unencrypted).
 */
export async function withEncryptionRecipientsFingerprint(
  snapshot: RestoreConfigSnapshot
): Promise<RestoreConfigSnapshot> {
  if (!snapshotEncryptsWithAge(snapshot)) {
    if (!snapshot.encryptionRecipientsHash) return snapshot;
    const { encryptionRecipientsHash: _drop, ...rest } = snapshot;
    return rest;
  }
  try {
    const recipients = await requireEncryptRecipients();
    return {
      ...snapshot,
      encryptionRecipientsHash: recipientSetFingerprint(recipients),
    };
  } catch {
    // The run fails later while resolving recipients for encryption; keep the
    // history row usable instead of failing the start here.
    return snapshot;
  }
}

/**
 * Resolve the recipients used to encrypt an artifact and, when the run has a
 * history row, persist their fingerprint on its snapshot *now*. The snapshot
 * therefore records the keys actually used, even if the key set changed
 * between creating the history row and encrypting.
 */
export async function resolveEncryptRecipientsForHistory(
  historyId?: string | null
): Promise<string[]> {
  const recipients = await requireEncryptRecipients();
  if (historyId) {
    await persistEncryptionRecipientsFingerprint(historyId, recipients);
  }
  return recipients;
}

/** Update the snapshot's recipient fingerprint to the keys just resolved. */
export async function persistEncryptionRecipientsFingerprint(
  historyId: string,
  recipients: readonly string[]
): Promise<void> {
  const hash = recipientSetFingerprint(recipients);
  const [row] = await db
    .select({ configSnapshot: backupHistory.configSnapshot })
    .from(backupHistory)
    .where(eq(backupHistory.id, historyId))
    .limit(1);
  if (!row?.configSnapshot) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.configSnapshot);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return;
  if (obj.encryptionRecipientsHash === hash) return;
  await db
    .update(backupHistory)
    .set({
      configSnapshot: JSON.stringify({ ...obj, encryptionRecipientsHash: hash }),
    })
    .where(eq(backupHistory.id, historyId));
}

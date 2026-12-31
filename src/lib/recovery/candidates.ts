import { getPeerInventory } from '@/lib/peer/inventory';

/** Instance meta-backups are named lazybackup-instance-<ts>.tar.gz.age (possibly under a prefix). */
export const INSTANCE_ARCHIVE_KEY_PATTERN = /(^|\/)lazybackup-instance-[^/]+\.tar\.gz\.age$/;
/** S3/SSH storage can hold plain (local destination) or passphrase-wrapped archives. */
export const REMOTE_INSTANCE_ARCHIVE_PATTERN =
  /(^|\/)lazybackup-instance-[^/]+\.tar\.gz(?:\.age)?$/;

export type InventoryObject = { key: string; size: number; mtime: string | number | Date };

export type RecoveryCandidate = {
  objectKey: string;
  sizeBytes: number;
  modifiedAt: string | null;
};

function toMillis(value: InventoryObject['mtime']): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') {
    // Epoch seconds vs milliseconds: anything before year 5138 in seconds is < 1e11.
    return value < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function filterCandidatesByPattern(
  objects: InventoryObject[],
  pattern: RegExp
): RecoveryCandidate[] {
  return objects
    .filter((object) => pattern.test(object.key))
    .map((object) => ({
      millis: toMillis(object.mtime),
      candidate: {
        objectKey: object.key,
        sizeBytes: object.size,
        modifiedAt: toMillis(object.mtime) > 0 ? new Date(toMillis(object.mtime)).toISOString() : null,
      },
    }))
    .sort((a, b) => b.millis - a.millis)
    .map((entry) => entry.candidate);
}

/** Newest first. Pure so it can be tested without the inventory store. */
export function filterRecoveryCandidates(objects: InventoryObject[]): RecoveryCandidate[] {
  return filterCandidatesByPattern(objects, INSTANCE_ARCHIVE_KEY_PATTERN);
}

/** Instance archives found directly in S3/SSH storage (plain or passphrase-wrapped). */
export function filterRemoteRecoveryCandidates(objects: InventoryObject[]): RecoveryCandidate[] {
  return filterCandidatesByPattern(objects, REMOTE_INSTANCE_ARCHIVE_PATTERN);
}

export function isRemoteInstanceArchiveKey(key: string): boolean {
  return REMOTE_INSTANCE_ARCHIVE_PATTERN.test(key);
}

export type RecoveryInventorySummary = {
  requestedAt: string | null;
  reportedAt: string | null;
  pending: boolean;
  objectCount: number;
};

export async function loadRecoveryInventory(peerId: string): Promise<{
  inventory: RecoveryInventorySummary | null;
  candidates: RecoveryCandidate[];
}> {
  const inventory = await getPeerInventory(peerId);
  if (!inventory) {
    return { inventory: null, candidates: [] };
  }
  const objects = (inventory.objects ?? []) as InventoryObject[];
  return {
    inventory: {
      requestedAt: toIso(inventory.requestedAt),
      reportedAt: toIso(inventory.reportedAt),
      pending: Boolean(inventory.pending),
      objectCount: objects.length,
    },
    candidates: filterRecoveryCandidates(objects),
  };
}

function toIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  if (typeof value === 'number') return new Date(value).toISOString();
  return null;
}

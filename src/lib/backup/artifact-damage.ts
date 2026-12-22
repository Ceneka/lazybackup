/**
 * Per-run damage marker stored in `backup_history.artifact_damage`.
 *
 * Set by verify/repair jobs when a run's manifest is not restorable as the
 * chunk store stands. `null` means no known damage for that run.
 */

export type ArtifactDamage = {
  missingChunks: number;
  damagedChunks: number;
  verifyRunId: string | null;
  detectedAt: string;
};

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** Parse the stored JSON; malformed values are ignored (treated as no damage). */
export function parseArtifactDamage(
  raw: string | null | undefined
): ArtifactDamage | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const detectedAt =
      typeof parsed.detectedAt === 'string' && parsed.detectedAt.trim()
        ? parsed.detectedAt
        : new Date(0).toISOString();
    return {
      missingChunks: toCount(parsed.missingChunks),
      damagedChunks: toCount(parsed.damagedChunks),
      verifyRunId:
        typeof parsed.verifyRunId === 'string' && parsed.verifyRunId
          ? parsed.verifyRunId
          : null,
      detectedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Damage to report for a history row. A run whose artifact is gone (replaced,
 * pruned) has nothing left to restore, so an old marker no longer matters.
 */
export function artifactDamageForRow(row: {
  artifactDamage?: string | null;
  artifactRemoved?: boolean | null;
}): ArtifactDamage | null {
  return row.artifactRemoved ? null : parseArtifactDamage(row.artifactDamage);
}

export function serializeArtifactDamage(damage: ArtifactDamage): string {
  return JSON.stringify({
    missingChunks: toCount(damage.missingChunks),
    damagedChunks: toCount(damage.damagedChunks),
    verifyRunId: damage.verifyRunId,
    detectedAt: damage.detectedAt,
  });
}

/**
 * Suggested Bro Space quota for an invite: what our current backups occupy
 * (latest successful run per config, times the versions we keep), plus room
 * to grow. Pure so the invite wizard and the API agree.
 */

export const SUGGEST_HEADROOM = 1.25;
export const SUGGEST_MIN_GB = 10;
export const SUGGEST_MAX_GB = 100_000;
const BYTES_PER_GB = 1e9;

export type QuotaBasisConfig = {
  enabled: boolean;
  /** totalSize of the latest successful run, or null when there is none. */
  latestSuccessBytes: number | null;
  /** Versions kept on the destination (1 when versioning is off). */
  versionsKept: number;
};

export type SuggestedQuota = {
  suggestedGb: number;
  basisBytes: number;
  /** Configs that contributed (enabled and with a successful run). 0 = no data. */
  configsCounted: number;
};

/** versionsKept for a config row: versioning off keeps exactly one copy. */
export function versionsKeptFor(config: {
  enableVersioning: boolean;
  versionsToKeep: number | null;
}): number {
  if (!config.enableVersioning) return 1;
  const kept = config.versionsToKeep ?? 1;
  return Math.max(1, Math.floor(kept));
}

export function suggestQuota(configs: QuotaBasisConfig[]): SuggestedQuota {
  let basisBytes = 0;
  let configsCounted = 0;
  for (const config of configs) {
    if (!config.enabled) continue;
    const bytes = config.latestSuccessBytes;
    if (bytes == null || !Number.isFinite(bytes) || bytes < 0) continue;
    basisBytes += bytes * Math.max(1, config.versionsKept);
    configsCounted += 1;
  }
  const rawGb = Math.ceil((basisBytes * SUGGEST_HEADROOM) / BYTES_PER_GB);
  const suggestedGb = Math.min(SUGGEST_MAX_GB, Math.max(SUGGEST_MIN_GB, rawGb));
  return { suggestedGb, basisBytes, configsCounted };
}

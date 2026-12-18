/**
 * Default for `enableDedup` on a new backup when the caller does not choose.
 *
 * On wherever deduplicated storage is supported, except a folder (`path`)
 * landing on a local or SSH destination: there the standard mirror with
 * hard-linked versions stays browsable and already deduplicates per file.
 * Linked copies and instance archives stay off.
 */
export function defaultEnableDedup(config: {
  sourceType: string
  destinationKind: string
  isCopy?: boolean
}): boolean {
  if (config.isCopy) return false
  if (config.sourceType === "lazybackup_instance") return false
  if (
    config.sourceType === "path" &&
    (config.destinationKind === "local" || config.destinationKind === "server")
  ) {
    return false
  }
  return true
}

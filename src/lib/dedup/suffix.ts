/** Pure manifest-name helpers (safe for client bundles: no Node imports). */
export const CHUNK_MANIFEST_SUFFIX = '.chunks.json';

/** Strip a trailing `.chunks.json` from any name/path; non-manifests are returned unchanged. */
export function stripChunkManifestSuffix(name: string): string {
  return name.endsWith(CHUNK_MANIFEST_SUFFIX)
    ? name.slice(0, -CHUNK_MANIFEST_SUFFIX.length)
    : name;
}

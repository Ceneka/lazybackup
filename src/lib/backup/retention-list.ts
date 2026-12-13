import * as fs from 'fs/promises';
import * as path from 'path';
import { isBackupArtifactFileName, type FileCandidate } from './file-retention';
import { expandLocalPath } from './local-paths';

export type LocalArtifactListing = {
  exists: boolean;
  /** Top-level backup archives directly under the destination. */
  files: FileCandidate[];
};

/**
 * List the artifacts age-based file retention would consider at a local
 * destination. Shared by the cleanup run and the retention preview so both see
 * the same files.
 */
export async function listLocalArtifactFiles(
  destinationPath: string
): Promise<LocalArtifactListing> {
  const expandedDir = expandLocalPath(destinationPath);

  try {
    const entries = await fs.readdir(expandedDir, { withFileTypes: true });
    const files: FileCandidate[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!isBackupArtifactFileName(entry.name)) continue;
      const stat = await fs.stat(path.join(expandedDir, entry.name));
      files.push({ name: entry.name, mtimeMs: stat.mtimeMs });
    }
    return { exists: true, files };
  } catch {
    return { exists: false, files: [] };
  }
}

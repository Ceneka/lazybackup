import { z } from 'zod';

export type StoredRunKind = 'archive' | 'dedup' | 'tree';

/** One backup found at the destination without a history row. */
export type StoredRunItem = {
  /** Stable id for import; derived from the storage entry. */
  id: string;
  kind: StoredRunKind;
  /** Version folder name, archive name, or the destination folder name. */
  name: string;
  versionName: string | null;
  artifactPath: string;
  createdAt: string;
  /** The time came from a version folder name (else the file/folder mtime). */
  fromVersionName: boolean;
  /** False for plain local/SSH trees that carry no completion mark. */
  complete: boolean;
  encrypted: boolean;
  fileCount: number | null;
  totalSize: number | null;
};

export type StoredRunsScan = {
  items: StoredRunItem[];
  warnings: string[];
};

export type ImportStoredRunsResult = {
  imported: Array<{
    id: string;
    historyId: string;
    artifactPath: string;
    createdAt: string;
  }>;
  skipped: Array<{ id: string; reason: string }>;
};

export const storedRunsImportSchema = z.object({
  confirm: z.literal(true),
  ids: z.array(z.string().min(1)).min(1).max(1000),
});

export type StoredRunsImportInput = z.infer<typeof storedRunsImportSchema>;

/** HTTP-status carrying error for the services (routes map it directly). */
export class StoredRunsRequestError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'StoredRunsRequestError';
    this.status = status;
  }
}

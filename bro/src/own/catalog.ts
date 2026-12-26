import type { Database } from 'bun:sqlite';
import type { Schedule } from './schedule';
import { scheduleFromRow, scheduleToRow } from './schedule';

/** Local catalog of own folders, versions and uploaded parts (the bro's sqlite). */

export type FolderRow = {
  id: string;
  label: string;
  source_path: string;
  keep_versions: number;
  schedule_kind: string;
  schedule_value: string;
  enabled: number;
  next_due_at: string | null;
  last_run_at: string | null;
  last_error: string | null;
  /** Stable code of `last_error`, so the UI can offer the right way out. */
  last_error_code?: string | null;
  /** Something the last finished run could not do, kept until the next run. */
  last_warning?: string | null;
  created_at: string;
};

export type VersionStatus = 'running' | 'complete' | 'failed' | 'deleting';

export type VersionRow = {
  id: string;
  folder_id: string;
  status: VersionStatus;
  started_at: string;
  finished_at: string | null;
  plain_bytes: number | null;
  cipher_bytes: number | null;
  part_count: number;
  tar_sha256: string | null;
  error: string | null;
  /** Files and links stored; null when an older LazyBro wrote the version. */
  file_count?: number | null;
  /** Items that existed but could not be read; null when unknown. */
  unreadable_count?: number | null;
};

export type PartRow = {
  version_id: string;
  n: number;
  key: string;
  plain_bytes: number;
  cipher_bytes: number;
  sha256_cipher: string;
  uploaded_at: string;
};

export function folderSchedule(row: FolderRow): Schedule {
  return scheduleFromRow(row.schedule_kind, row.schedule_value);
}

export function insertFolder(
  db: Database,
  row: Omit<FolderRow, 'schedule_kind' | 'schedule_value'> & { schedule: Schedule }
): void {
  const { kind, value } = scheduleToRow(row.schedule);
  db.query(
    `INSERT INTO own_folders (id, label, source_path, keep_versions, schedule_kind, schedule_value,
       enabled, next_due_at, last_run_at, last_error, created_at)
     VALUES ($id, $label, $source_path, $keep_versions, $kind, $value, $enabled, $next_due_at,
       $last_run_at, $last_error, $created_at)`
  ).run({
    $id: row.id,
    $label: row.label,
    $source_path: row.source_path,
    $keep_versions: row.keep_versions,
    $kind: kind,
    $value: value,
    $enabled: row.enabled,
    $next_due_at: row.next_due_at,
    $last_run_at: row.last_run_at,
    $last_error: row.last_error,
    $created_at: row.created_at,
  });
}

export function listFolders(db: Database): FolderRow[] {
  return db.query(`SELECT * FROM own_folders ORDER BY created_at, id`).all() as FolderRow[];
}

export function getFolder(db: Database, id: string): FolderRow | null {
  return (db.query(`SELECT * FROM own_folders WHERE id = ?`).get(id) as FolderRow | null) ?? null;
}

export function getFolderBySource(db: Database, sourcePath: string): FolderRow | null {
  return (
    (db.query(`SELECT * FROM own_folders WHERE source_path = ?`).get(sourcePath) as FolderRow | null) ??
    null
  );
}

/** Column patch for own_folders. Keys are fixed names, never user input. */
export function updateFolder(
  db: Database,
  id: string,
  patch: Partial<Pick<FolderRow, 'label' | 'keep_versions' | 'enabled' | 'next_due_at' | 'last_run_at' | 'last_error' | 'last_error_code' | 'last_warning'>> & {
    schedule?: Schedule;
  }
): void {
  const sets: string[] = [];
  const params: Record<string, string | number | null> = { $id: id };
  const assign = (column: string, param: string, value: string | number | null) => {
    sets.push(`${column} = ${param}`);
    params[param] = value;
  };
  if (patch.label !== undefined) assign('label', '$label', patch.label);
  if (patch.keep_versions !== undefined) assign('keep_versions', '$keep_versions', patch.keep_versions);
  if (patch.enabled !== undefined) assign('enabled', '$enabled', patch.enabled);
  if (patch.next_due_at !== undefined) assign('next_due_at', '$next_due_at', patch.next_due_at);
  if (patch.last_run_at !== undefined) assign('last_run_at', '$last_run_at', patch.last_run_at);
  if (patch.last_error !== undefined) assign('last_error', '$last_error', patch.last_error);
  if (patch.last_error_code !== undefined) assign('last_error_code', '$last_error_code', patch.last_error_code);
  if (patch.last_warning !== undefined) assign('last_warning', '$last_warning', patch.last_warning);
  if (patch.schedule) {
    const { kind, value } = scheduleToRow(patch.schedule);
    assign('schedule_kind', '$schedule_kind', kind);
    assign('schedule_value', '$schedule_value', value);
  }
  if (sets.length === 0) return;
  db.query(`UPDATE own_folders SET ${sets.join(', ')} WHERE id = $id`).run(params);
}

export function deleteFolderRow(db: Database, id: string): void {
  db.query(`DELETE FROM own_folders WHERE id = ?`).run(id);
}

export type FolderVersionSummary = { count: number; latestAt: string | null; bytes: number };

/** Complete-version counts and sizes per folder, for the folder list. */
export function versionSummaries(db: Database): Map<string, FolderVersionSummary> {
  const rows = db
    .query(
      `SELECT folder_id, COUNT(*) AS count, MAX(COALESCE(finished_at, started_at)) AS latest,
         COALESCE(SUM(cipher_bytes), 0) AS bytes
       FROM own_versions WHERE status = 'complete' GROUP BY folder_id`
    )
    .all() as Array<{ folder_id: string; count: number; latest: string | null; bytes: number }>;
  return new Map(
    rows.map((row) => [row.folder_id, { count: Number(row.count), latestAt: row.latest, bytes: Number(row.bytes) }])
  );
}

export function insertVersion(db: Database, row: VersionRow): void {
  db.query(
    `INSERT INTO own_versions (id, folder_id, status, started_at, finished_at, plain_bytes, cipher_bytes,
       part_count, tar_sha256, error)
     VALUES ($id, $folder_id, $status, $started_at, $finished_at, $plain_bytes, $cipher_bytes,
       $part_count, $tar_sha256, $error)`
  ).run({
    $id: row.id,
    $folder_id: row.folder_id,
    $status: row.status,
    $started_at: row.started_at,
    $finished_at: row.finished_at,
    $plain_bytes: row.plain_bytes,
    $cipher_bytes: row.cipher_bytes,
    $part_count: row.part_count,
    $tar_sha256: row.tar_sha256,
    $error: row.error,
  });
}

export function getVersion(db: Database, id: string): VersionRow | null {
  return (db.query(`SELECT * FROM own_versions WHERE id = ?`).get(id) as VersionRow | null) ?? null;
}

/** Newest first. Ordered by start time: version ids only have one-second resolution. */
export function listVersions(db: Database, folderId: string): VersionRow[] {
  return db
    .query(`SELECT * FROM own_versions WHERE folder_id = ? ORDER BY started_at DESC, id DESC`)
    .all(folderId) as VersionRow[];
}

export function updateVersion(
  db: Database,
  id: string,
  patch: Partial<Omit<VersionRow, 'id' | 'folder_id' | 'started_at'>>
): void {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return;
  const sets = entries.map(([column]) => `${column} = $${column}`).join(', ');
  const params: Record<string, string | number | null> = { $id: id };
  for (const [column, value] of entries) params[`$${column}`] = value as string | number | null;
  db.query(`UPDATE own_versions SET ${sets} WHERE id = $id`).run(params);
}

export function deleteVersionRow(db: Database, id: string): void {
  db.query(`DELETE FROM own_versions WHERE id = ?`).run(id);
}

export function insertPart(db: Database, row: PartRow): void {
  db.query(
    `INSERT INTO own_parts (version_id, n, key, plain_bytes, cipher_bytes, sha256_cipher, uploaded_at)
     VALUES ($version_id, $n, $key, $plain_bytes, $cipher_bytes, $sha256_cipher, $uploaded_at)`
  ).run({
    $version_id: row.version_id,
    $n: row.n,
    $key: row.key,
    $plain_bytes: row.plain_bytes,
    $cipher_bytes: row.cipher_bytes,
    $sha256_cipher: row.sha256_cipher,
    $uploaded_at: row.uploaded_at,
  });
}

/** After a crash, versions left "running" can never finish. */
export function failInterruptedVersions(db: Database, now: string): number {
  const result = db
    .query(
      `UPDATE own_versions SET status = 'failed', finished_at = ?, error = 'Interrupted before it finished'
       WHERE status = 'running'`
    )
    .run(now);
  return Number(result.changes || 0);
}

export function clearVersionCatalog(db: Database): void {
  db.query(`DELETE FROM own_versions`).run();
}

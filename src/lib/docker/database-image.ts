/**
 * Recognize database images so the UI and Validate can warn about copying a
 * live database volume. Client-safe: no Node-only imports.
 */
export type DatabaseImageKind = 'postgres' | 'mysql' | 'mariadb' | 'mongo';

export function detectDatabaseImage(image: string | null | undefined): DatabaseImageKind | null {
  const value = (image ?? '').toLowerCase();
  if (!value) return null;
  if (value.includes('mongo')) return 'mongo';
  if (value.includes('mariadb')) return 'mariadb';
  if (value.includes('mysql')) return 'mysql';
  if (
    value.includes('postgres') ||
    value.includes('postgis') ||
    value.includes('timescale') ||
    value.includes('pgvector')
  ) {
    return 'postgres';
  }
  if (value.includes('percona')) return 'mysql';
  return null;
}

export function databaseVolumeHint(
  containerName: string,
  engine: DatabaseImageKind
): string {
  const base = `This volume belongs to a running database (${containerName}). A copy taken while it runs may not restore.`;
  return engine === 'mongo'
    ? `${base} Stop the container during the backup.`
    : `${base} Make a Database backup, or stop the container during the backup.`;
}

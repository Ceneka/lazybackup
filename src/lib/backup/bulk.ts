import { slugifyName, type EndpointKind } from '@/lib/backup/destination';
import { z } from 'zod';

/** Maximum number of backups one bulk create may produce. */
export const BULK_CREATE_MAX_ITEMS = 100;

export const bulkBackupItemSchema = z
  .object({
    volumeName: z.string().min(1).optional(),
    databaseName: z.string().min(1).optional(),
  })
  .superRefine((item, ctx) => {
    const given = [item.volumeName, item.databaseName].filter(
      (value) => value !== undefined
    ).length;
    if (given !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of volumeName or databaseName',
      });
    }
  });

export type BulkBackupItem = {
  volumeName?: string;
  databaseName?: string;
};

export const bulkCreateBackupsSchema = z.object({
  template: z.record(z.string(), z.unknown()),
  items: z
    .array(bulkBackupItemSchema)
    .min(1, 'Select at least one item')
    .max(BULK_CREATE_MAX_ITEMS, `At most ${BULK_CREATE_MAX_ITEMS} items per request`),
});

export type BulkCreateBackupsInput = z.infer<typeof bulkCreateBackupsSchema>;

export type BulkItemKind = 'volume' | 'database';

export function bulkItemKindForSourceType(
  sourceType: unknown
): BulkItemKind | null {
  if (sourceType === 'docker_volume') return 'volume';
  if (sourceType === 'database') return 'database';
  return null;
}

export function bulkItemName(item: BulkBackupItem, kind: BulkItemKind): string {
  return (kind === 'volume' ? item.volumeName : item.databaseName) ?? '';
}

/** Recipe placeholder names that should not prefix the item name. */
const DEFAULT_TEMPLATE_NAMES = new Set(['docker volume', 'database dump']);

/** `<template name> - <item>`, or just `<item>` for an empty/default template name. */
export function bulkBackupName(templateName: string, itemName: string): string {
  const base = templateName.trim();
  if (!base || DEFAULT_TEMPLATE_NAMES.has(base.toLowerCase())) return itemName;
  return `${base} - ${itemName}`;
}

/**
 * Base destination without trailing slash or (for server/S3/peer endpoints)
 * empty or `.` segments, so appending a slug always yields a normalized path.
 */
export function normalizeBulkDestinationBase(
  destinationKind: EndpointKind | string | null | undefined,
  base: string
): string {
  const trimmed = base.trim().replace(/\\/g, '/');
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  if (trimmed === '~') return '~';
  let withoutTrailing = trimmed.replace(/\/+$/, '');
  if (destinationKind === 'local') return withoutTrailing || '/';
  const absolute = withoutTrailing.startsWith('/');
  const segments = withoutTrailing
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  withoutTrailing = `${absolute ? '/' : ''}${segments.join('/')}`;
  return withoutTrailing || (absolute ? '/' : '');
}

/** `<template destination>/<slug>` with normalized separators. */
export function appendBulkDestinationSlug(
  destinationKind: EndpointKind | string | null | undefined,
  templateDestination: string,
  slug: string
): string {
  const base = normalizeBulkDestinationBase(destinationKind, templateDestination);
  if (!base) return slug;
  if (base === '/') return `/${slug}`;
  if (base === '~') return `~/${slug}`;
  return `${base}/${slug}`;
}

export type BulkDerivedTarget = {
  itemName: string;
  name: string;
  destinationPath: string;
  slug: string;
};

/**
 * Derive one ordinary backup name and destination per selected item. Slugs
 * that collide with an existing destination (via `isDestinationTaken`) or with
 * an earlier item get `-2`, `-3`, … appended.
 */
export function deriveBulkTargets(
  input: {
    kind: BulkItemKind;
    templateName: string;
    templateDestination: string;
    destinationKind?: EndpointKind | string | null;
    items: BulkBackupItem[];
  },
  isDestinationTaken?: (destinationPath: string) => boolean
): BulkDerivedTarget[] {
  const used: string[] = [];
  return input.items.map((item) => {
    const itemName = bulkItemName(item, input.kind);
    const baseSlug = slugifyName(itemName);
    let suffix = 1;
    let slug = baseSlug;
    let destinationPath = '';
    for (;;) {
      destinationPath = appendBulkDestinationSlug(
        input.destinationKind,
        input.templateDestination,
        slug
      );
      const collidesInBatch = used.includes(destinationPath);
      const collidesExisting = !collidesInBatch && Boolean(isDestinationTaken?.(destinationPath));
      if (!collidesInBatch && !collidesExisting) break;
      suffix += 1;
      slug = `${baseSlug}-${suffix}`;
    }
    used.push(destinationPath);
    return {
      itemName,
      name: bulkBackupName(input.templateName, itemName),
      destinationPath,
      slug,
    };
  });
}

/** Database names hidden from the database picker. */
export const HIDDEN_DATABASE_NAMES = new Set([
  'template0',
  'template1',
  'information_schema',
  'performance_schema',
  'mysql',
  'sys',
]);

/** Databases shown in the picker; `postgres` stays but is marked as usually empty. */
export function filterListedDatabases(names: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    if (HIDDEN_DATABASE_NAMES.has(name.toLowerCase())) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    kept.push(name);
  }
  return kept.sort((a, b) => a.localeCompare(b));
}

/** Extra note shown next to a listed database name. */
export function databaseListNote(name: string): string | null {
  return name === 'postgres' ? 'usually empty' : null;
}

type CoverageConfig = {
  name: string;
  copyOfConfigId?: string | null;
  sourceKind?: string | null;
  serverId?: string | null;
  sourceType?: string | null;
  sourcePath: string;
  dbEngine?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbPort?: number | null;
};

/**
 * Name of an existing backup of the same host that already covers `volumeName`,
 * or null when none does.
 */
export function findVolumeCoverName(
  backups: CoverageConfig[],
  host: { sourceKind: string; serverId?: string | null },
  volumeName: string
): string | null {
  for (const backup of backups) {
    if (backup.copyOfConfigId) continue;
    if (backup.sourceType !== 'docker_volume') continue;
    if (backup.sourceKind !== host.sourceKind) continue;
    if (host.sourceKind === 'server' && backup.serverId !== (host.serverId || null)) {
      continue;
    }
    if (backup.sourcePath === volumeName) return backup.name;
  }
  return null;
}

function defaultDbPort(engine: string | null | undefined): number | null {
  if (engine === 'postgres') return 5432;
  if (engine === 'mysql' || engine === 'mariadb') return 3306;
  return null;
}

export type DatabaseCoverageSource = {
  sourceKind: string;
  serverId?: string | null;
  dbEngine?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbPort?: number | string | null;
};

/** Name of an existing backup of the same database on the same host, or null. */
export function findDatabaseCoverName(
  backups: CoverageConfig[],
  current: DatabaseCoverageSource,
  databaseName: string
): string | null {
  const currentHost = (current.dbHost || '127.0.0.1').trim() || '127.0.0.1';
  const currentPort = current.dbPort ? Number(current.dbPort) : defaultDbPort(current.dbEngine);
  const currentContainer =
    current.dbClient === 'docker' ? (current.dbContainer || '').trim() : '';
  for (const backup of backups) {
    if (backup.copyOfConfigId) continue;
    if (backup.sourceType !== 'database') continue;
    if (backup.sourceKind !== current.sourceKind) continue;
    if (
      current.sourceKind === 'server' &&
      backup.serverId !== (current.serverId || null)
    ) {
      continue;
    }
    if (backup.sourcePath !== databaseName) continue;
    if ((backup.dbEngine || null) !== (current.dbEngine || null)) continue;
    if ((backup.dbClient || null) !== (current.dbClient || null)) continue;
    const backupHost = (backup.dbHost || '127.0.0.1').trim() || '127.0.0.1';
    if (backupHost !== currentHost) continue;
    const backupPort = backup.dbPort ? Number(backup.dbPort) : defaultDbPort(backup.dbEngine);
    if (backupPort !== currentPort) continue;
    const backupContainer =
      backup.dbClient === 'docker' ? (backup.dbContainer || '').trim() : '';
    if (backupContainer !== currentContainer) continue;
    return backup.name;
  }
  return null;
}

import type { AuthPermissionView } from '@/lib/auth/permissions';
import { RemoteExecPermissionError } from '@/lib/auth/permissions';
import { BackupConfigReferenceError } from './config-update';
import { DestinationConflictError } from './config-errors';
import type { DestinationConflict, EndpointKind } from './destination';
import { findExactConflictInList } from './destination';
import {
  listDestinationScopes,
  loadPhysicalDestinationEndpoint,
} from './destination-endpoints';
import { LocalDestinationInvalidError } from './local-paths';
import { LinkedCopyValidationError } from './linked-copy';
import { TransferKeyRequiredError } from './transfer-keys';
import {
  bulkCreateBackupsSchema,
  bulkItemKindForSourceType,
  bulkItemName,
  deriveBulkTargets,
  type BulkBackupItem,
  type BulkItemKind,
} from './bulk';
import {
  insertNewBackupRows,
  loadCompleteBackupConfig,
  newBackupRow,
  scheduleCreatedBackup,
  validateNewBackupConfig,
} from './create-config';
import { z } from 'zod';

export class BulkCreateError extends Error {
  readonly status: number;
  readonly details?: unknown;
  readonly conflictingBackup?: DestinationConflict;

  constructor(
    message: string,
    options: {
      status: number;
      details?: unknown;
      conflictingBackup?: DestinationConflict;
    }
  ) {
    super(message);
    this.name = 'BulkCreateError';
    this.status = options.status;
    this.details = options.details;
    this.conflictingBackup = options.conflictingBackup;
  }
}

export function bulkItemLabel(
  index: number,
  kind: BulkItemKind,
  name?: string
): string {
  return name
    ? `Item ${index + 1} (${kind} "${name}")`
    : `Item ${index + 1} (${kind})`;
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length
        ? `${issue.path.map(String).join('.')}: ${issue.message}`
        : issue.message
    )
    .join('; ');
}

function wrapItemError(error: unknown, label: string): BulkCreateError {
  if (error instanceof BulkCreateError) {
    return new BulkCreateError(`${label}: ${error.message}`, {
      status: error.status,
      details: error.details,
      conflictingBackup: error.conflictingBackup,
    });
  }
  if (error instanceof DestinationConflictError) {
    return new BulkCreateError(`${label}: ${error.message}`, {
      status: 409,
      conflictingBackup: error.conflictingBackup,
    });
  }
  if (error instanceof BackupConfigReferenceError) {
    return new BulkCreateError(`${label}: Validation error`, {
      status: 400,
      details: error.issues,
    });
  }
  if (error instanceof LinkedCopyValidationError) {
    return new BulkCreateError(`${label}: Validation error`, {
      status: 400,
      details: error.issues,
    });
  }
  if (error instanceof z.ZodError) {
    const message = zodMessage(error);
    return new BulkCreateError(
      `${label}: ${message || 'Validation error'}`,
      { status: 400, details: error.issues }
    );
  }
  if (error instanceof RemoteExecPermissionError) {
    return new BulkCreateError(`${label}: ${error.message}`, { status: 403 });
  }
  if (
    error instanceof TransferKeyRequiredError ||
    error instanceof LocalDestinationInvalidError
  ) {
    return new BulkCreateError(`${label}: ${error.message}`, { status: 400 });
  }
  const message = error instanceof Error ? error.message : 'Failed to create backup';
  return new BulkCreateError(`${label}: ${message}`, { status: 500 });
}

/**
 * Create one ordinary backup config per selected volume/database. Every item
 * runs the same validation, destination guard and permission checks as
 * POST /api/backups; all rows are inserted only when every item is valid.
 */
export async function createBackupConfigsBulk(
  input: unknown,
  auth: AuthPermissionView
) {
  let parsed: z.output<typeof bulkCreateBackupsSchema>;
  try {
    parsed = bulkCreateBackupsSchema.parse(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const message = error.issues
        .map((issue) => {
          const [root, index] = issue.path;
          const prefix =
            root === 'items' && typeof index === 'number'
              ? `Item ${index + 1}: `
              : '';
          return `${prefix}${issue.message}`;
        })
        .join('; ');
      throw new BulkCreateError(message || 'Validation error', {
        status: 400,
        details: error.issues,
      });
    }
    throw error;
  }
  const template = parsed.template as Record<string, unknown>;

  if (
    typeof template.copyOfConfigId === 'string' &&
    template.copyOfConfigId.trim()
  ) {
    throw new BulkCreateError('Linked copies cannot be created in bulk', {
      status: 400,
    });
  }

  const kind = bulkItemKindForSourceType(template.sourceType);
  if (!kind) {
    throw new BulkCreateError(
      'Bulk create only supports Docker volume and database backups',
      { status: 400 }
    );
  }
  if (kind === 'database' && template.dbEngine === 'sqlite') {
    throw new BulkCreateError(
      'Bulk create supports PostgreSQL, MySQL and MariaDB databases (not SQLite)',
      { status: 400 }
    );
  }
  if (
    template.name !== undefined &&
    template.name !== null &&
    typeof template.name !== 'string'
  ) {
    throw new BulkCreateError('Template name must be a string', { status: 400 });
  }
  if (
    typeof template.destinationPath !== 'string' ||
    !template.destinationPath.trim()
  ) {
    throw new BulkCreateError('Template destinationPath is required', {
      status: 400,
    });
  }

  const items: BulkBackupItem[] = parsed.items;
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const itemName = bulkItemName(item, kind);
    const rawName = item.volumeName ?? item.databaseName ?? '';
    if (!itemName) {
      throw new BulkCreateError(
        `${bulkItemLabel(index, kind, rawName)}: use ${
          kind === 'volume' ? 'volumeName' : 'databaseName'
        } for this template`,
        { status: 400 }
      );
    }
    if (seen.has(itemName)) {
      throw new BulkCreateError(
        `${bulkItemLabel(index, kind, itemName)}: duplicate item`,
        { status: 400 }
      );
    }
    seen.add(itemName);
  }

  const templateName = typeof template.name === 'string' ? template.name : '';
  const destinationKind = (template.destinationKind ??
    'local') as EndpointKind;
  const destinationServerId =
    typeof template.destinationServerId === 'string'
      ? template.destinationServerId
      : null;
  const destinationS3ProfileId =
    typeof template.destinationS3ProfileId === 'string'
      ? template.destinationS3ProfileId
      : null;
  const destinationPeerId =
    typeof template.destinationPeerId === 'string'
      ? template.destinationPeerId
      : null;

  const scopes = await listDestinationScopes();
  const endpointOptions = {
    destinationKind,
    destinationServerId,
    destinationS3ProfileId,
    destinationPeerId,
  };
  let physical: Awaited<ReturnType<typeof loadPhysicalDestinationEndpoint>> = {};
  try {
    physical = await loadPhysicalDestinationEndpoint({
      destinationKind,
      destinationServerId,
      destinationS3ProfileId,
    });
  } catch {
    // An invalid/missing endpoint id is reported by the per-item validation.
  }
  const conflictOptions = { ...endpointOptions, ...physical };
  const targets = deriveBulkTargets(
    {
      kind,
      templateName,
      templateDestination: template.destinationPath,
      destinationKind,
      items,
    },
    (destinationPath) =>
      Boolean(
        findExactConflictInList(
          scopes,
          destinationPath,
          undefined,
          conflictOptions
        )
      )
  );

  const prepared = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    const label = bulkItemLabel(index, kind, target.itemName);
    const candidateBody = {
      ...template,
      name: target.name,
      sourcePath: target.itemName,
      destinationPath: target.destinationPath,
    };
    try {
      prepared.push(await validateNewBackupConfig(candidateBody, auth));
    } catch (error) {
      throw wrapItemError(error, label);
    }
  }

  const now = new Date();
  const rows = prepared.map((validated) => newBackupRow(validated, now));
  await insertNewBackupRows(rows);

  const created = [];
  for (const row of rows) {
    const complete = await loadCompleteBackupConfig(row.id);
    const scheduled = await scheduleCreatedBackup(complete);
    if (scheduled) created.push(scheduled);
  }
  return created;
}

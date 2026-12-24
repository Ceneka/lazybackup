import type { DestinationConflict } from './destination';

export class BackupConfigNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `Backup configuration not found: ${id}` : 'Backup configuration not found');
    this.name = 'BackupConfigNotFoundError';
  }
}

export class DestinationConflictError extends Error {
  readonly status = 409;
  readonly conflictingBackup: DestinationConflict;

  constructor(conflictingBackup: DestinationConflict) {
    super(`Destination path is already used by backup "${conflictingBackup.name}"`);
    this.name = 'DestinationConflictError';
    this.conflictingBackup = conflictingBackup;
  }
}

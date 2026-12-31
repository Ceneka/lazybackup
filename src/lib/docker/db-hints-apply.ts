import type { ContainerDatabaseHints } from './containers';

export type DbHintField =
  | 'dbEngine'
  | 'dbUser'
  | 'dbPassword'
  | 'sourcePath'
  | 'dbHost'
  | 'dbPort';

export type DbHintFormFields = Record<DbHintField, string>;

/**
 * Overlay container hints on the database form fields, replacing every field
 * the operator has not edited themselves (also non-empty recipe defaults).
 * Pure so the form wiring can be tested without rendering.
 */
export function applyContainerDbHintsToForm<T extends DbHintFormFields>(
  current: T,
  hints: ContainerDatabaseHints,
  touched: ReadonlySet<DbHintField>
): { next: T; changed: DbHintField[] } {
  const next = { ...current };
  const changed: DbHintField[] = [];
  const set = (field: DbHintField, value: string | undefined) => {
    if (value === undefined || touched.has(field)) return;
    if (next[field] === value) return;
    next[field] = value;
    changed.push(field);
  };

  set('dbEngine', hints.engine);
  set('dbUser', hints.user);
  set('dbPassword', hints.password);
  set('sourcePath', hints.database);
  set('dbHost', hints.host);
  set('dbPort', hints.port != null ? String(hints.port) : undefined);

  return { next, changed };
}

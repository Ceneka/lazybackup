/**
 * Client-side helpers for the database restore dialog's target connection.
 * Pure so the defaults/payload rules can be tested without rendering.
 */
import {
  databaseTargetIsRetarget,
  type RestoreDatabaseTarget,
} from './database-restore-target';

export type DatabaseConnectionFormValues = {
  client: 'native' | 'docker';
  container: string;
  host: string;
  port: string;
  user: string;
  password: string;
};

export type DatabaseConnectionDefaults = {
  engine?: string | null;
  client?: string | null;
  container?: string | null;
  host?: string | null;
  port?: number | null;
  user?: string | null;
};

type EntryWithDatabaseDefaults = {
  restoreDefaults?: {
    databaseConnection?: DatabaseConnectionDefaults | null;
  } | null;
  backupConfig?: {
    dbEngine?: string | null;
    dbClient?: string | null;
    dbContainer?: string | null;
    dbHost?: string | null;
    dbPort?: number | null;
    dbUser?: string | null;
  } | null;
};

export function databaseDefaultsFromEntry(
  entry: EntryWithDatabaseDefaults
): DatabaseConnectionDefaults {
  const fromRun = entry.restoreDefaults?.databaseConnection;
  if (fromRun) return fromRun;
  const config = entry.backupConfig;
  return {
    engine: config?.dbEngine ?? null,
    client: config?.dbClient ?? null,
    container: config?.dbContainer ?? null,
    host: config?.dbHost ?? null,
    port: config?.dbPort ?? null,
    user: config?.dbUser ?? null,
  };
}

function defaultPortFor(defaults?: DatabaseConnectionDefaults | null): number | null {
  if (defaults?.port != null) return defaults.port;
  if (defaults?.engine === 'postgres') return 5432;
  if (defaults?.engine === 'mysql' || defaults?.engine === 'mariadb') return 3306;
  return null;
}

export function initialDatabaseConnectionForm(
  defaults?: DatabaseConnectionDefaults | null
): DatabaseConnectionFormValues {
  const port = defaultPortFor(defaults);
  return {
    client: defaults?.client === 'docker' ? 'docker' : 'native',
    container: defaults?.container?.trim() ?? '',
    host: defaults?.host?.trim() || '127.0.0.1',
    port: port != null ? String(port) : '',
    user: defaults?.user?.trim() ?? '',
    // Never prefilled: empty means "use the saved password".
    password: '',
  };
}

/** User-facing problem with the connection fields, or null when they are usable. */
export function databaseConnectionFormIssue(
  form: DatabaseConnectionFormValues
): string | null {
  if (!form.host.trim()) return 'Database host is required';
  if (!form.user.trim()) return 'Database user is required';
  if (form.client === 'docker' && !form.container.trim()) {
    return 'Container name is required for docker client mode';
  }
  const portText = form.port.trim();
  if (portText) {
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
      return 'Port must be a number between 1 and 65535';
    }
  }
  return null;
}

/**
 * Connection override to send, or undefined when the form still matches the
 * run's target. A typed password always counts as an override.
 */
export function databaseTargetFromForm(input: {
  form: DatabaseConnectionFormValues;
  defaults?: DatabaseConnectionDefaults | null;
}): RestoreDatabaseTarget | undefined {
  const form = input.form;
  const defaults = initialDatabaseConnectionForm(input.defaults);
  const portText = form.port.trim();
  const port = portText ? Number(portText) : undefined;
  const target: RestoreDatabaseTarget = {
    client: form.client,
    ...(form.client === 'docker' && form.container.trim()
      ? { container: form.container.trim() }
      : {}),
    host: form.host.trim(),
    ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
    user: form.user.trim(),
    ...(form.password ? { password: form.password } : {}),
  };
  const defaultPort = defaultPortFor(input.defaults);
  const changed =
    databaseTargetIsRetarget(target, {
      dbClient: defaults.client,
      dbContainer: defaults.container,
      dbHost: defaults.host,
      dbUser: defaults.user,
    }) ||
    Boolean(form.password) ||
    (port !== undefined && port !== defaultPort);
  return changed ? target : undefined;
}

/** "Create the database" default: on when the name or host differs from the run's. */
export function defaultCreateDatabase(input: {
  targetName: string | null | undefined;
  originalTarget: string | null | undefined;
  hostChanged: boolean;
}): boolean {
  if (input.hostChanged) return true;
  const target = (input.targetName ?? '').trim();
  const original = (input.originalTarget ?? '').trim();
  return Boolean(target && target !== original);
}

/**
 * Optional connection settings for a database restore: where the target
 * database lives and which credentials to use, instead of the dump's source.
 * Pure validation/merge helpers shared by the REST route, MCP and the restore
 * pipeline. The password is never returned, logged or stored in summaries.
 */
import { z } from 'zod';
import { restoreRequestError } from './restore-errors';

export type RestoreDatabaseClient = 'native' | 'docker';

export type RestoreDatabaseTarget = {
  client?: RestoreDatabaseClient;
  container?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
};

/** Same characters Docker accepts for a container name (see docker/volumes). */
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const restoreDatabaseTargetSchema = z.object({
  client: z.enum(['native', 'docker']).optional(),
  container: z.string().trim().min(1).optional(),
  host: z.string().trim().min(1).optional(),
  port: z
    .preprocess(
      (v) => (v === null || v === undefined || v === '' ? undefined : v),
      z.coerce.number().int().min(1).max(65535).optional()
    )
    .optional(),
  user: z.string().trim().min(1).optional(),
  password: z.string().optional(),
});

export function isRestorableDatabaseEngine(
  engine: string | null | undefined
): boolean {
  return engine === 'postgres' || engine === 'mysql' || engine === 'mariadb';
}

function trimmed(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

/** Drop blank fields; an empty password means "use the saved password". */
export function cleanRestoreDatabaseTarget(
  target: RestoreDatabaseTarget | null | undefined
): RestoreDatabaseTarget | undefined {
  if (!target) return undefined;
  const clean: RestoreDatabaseTarget = {};
  if (target.client) clean.client = target.client;
  const container = trimmed(target.container);
  if (container) clean.container = container;
  const host = trimmed(target.host);
  if (host) clean.host = host;
  if (target.port !== undefined && target.port !== null) clean.port = target.port;
  const user = trimmed(target.user);
  if (user) clean.user = user;
  if (target.password) clean.password = target.password;
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export type RestoreDatabaseConnectionDefaults = {
  dbClient?: string | null;
  dbContainer?: string | null;
  dbUser?: string | null;
};

/**
 * Validate `databaseTarget` / `createDatabase` for a restore request. Throws a
 * RestoreError (400) for wrong source types, SQLite, invalid fields or a
 * docker client without a container.
 */
export function validateRestoreDatabaseOptions(input: {
  sourceType: string;
  engine: string | null | undefined;
  target?: RestoreDatabaseTarget;
  createDatabase?: boolean;
  defaults?: RestoreDatabaseConnectionDefaults;
}): RestoreDatabaseTarget | undefined {
  const target = cleanRestoreDatabaseTarget(input.target);
  if (!target && input.createDatabase === undefined) return undefined;
  if (input.sourceType !== 'database') {
    throw restoreRequestError(
      'Database connection settings are only supported for database restores'
    );
  }
  if (!isRestorableDatabaseEngine(input.engine)) {
    throw restoreRequestError(
      'Database connection settings are only supported for Postgres, MySQL and MariaDB'
    );
  }
  if (!target) return undefined;
  if (target.container !== undefined && !CONTAINER_NAME_RE.test(target.container)) {
    throw restoreRequestError(`Invalid Docker container name: ${target.container}`);
  }
  if (target.host !== undefined && /[\r\n\0]/.test(target.host)) {
    throw restoreRequestError('Invalid database host');
  }
  if (target.user !== undefined && /[\r\n\0]/.test(target.user)) {
    throw restoreRequestError('Invalid database user');
  }
  if (target.password !== undefined && /[\r\n\0]/.test(target.password)) {
    throw restoreRequestError('Database password contains invalid characters');
  }
  const client = target.client ?? input.defaults?.dbClient ?? 'native';
  const container = target.container ?? trimmed(input.defaults?.dbContainer);
  if (client === 'docker' && !container) {
    throw restoreRequestError('Container name is required for docker client mode');
  }
  const user = target.user ?? trimmed(input.defaults?.dbUser);
  if (!user) {
    throw restoreRequestError('Database user is required');
  }
  return target;
}

export type DatabaseConnectionOrigin = {
  dbClient?: string | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbUser?: string | null;
};

/**
 * True when the connection override moves the restore to another client,
 * container, host or user. Port and password changes are not retargets.
 */
export function databaseTargetIsRetarget(
  target: RestoreDatabaseTarget | undefined,
  origin: DatabaseConnectionOrigin
): boolean {
  const clean = cleanRestoreDatabaseTarget(target);
  if (!clean) return false;
  const originalClient = trimmed(origin.dbClient) ?? 'native';
  if (clean.client && clean.client !== originalClient) return true;
  if (
    clean.container &&
    clean.container !== (trimmed(origin.dbContainer) ?? '')
  ) {
    return true;
  }
  if (
    clean.host &&
    clean.host !== (trimmed(origin.dbHost) ?? '127.0.0.1')
  ) {
    return true;
  }
  if (clean.user && clean.user !== (trimmed(origin.dbUser) ?? '')) return true;
  return false;
}

export type ResolvedDatabaseConnectionFields = {
  dbEngine?: string | null;
  dbClient: string | null;
  dbContainer: string | null;
  dbHost: string | null;
  dbPort: number | null;
  dbUser: string | null;
  dbPassword: string | null;
};

/** Overlay the request's target on the run's connection; validated first. */
export function resolveRestoreDatabaseConnection<
  T extends ResolvedDatabaseConnectionFields,
>(input: {
  connection: T;
  target?: RestoreDatabaseTarget;
  createDatabase?: boolean;
}): T {
  const target = validateRestoreDatabaseOptions({
    sourceType: 'database',
    engine: input.connection.dbEngine,
    target: input.target,
    createDatabase: input.createDatabase,
    defaults: input.connection,
  });
  if (!target) return input.connection;
  const client = target.client ?? input.connection.dbClient;
  return {
    ...input.connection,
    dbClient: client,
    dbContainer:
      client === 'docker'
        ? target.container ?? input.connection.dbContainer ?? null
        : null,
    dbHost: target.host ?? input.connection.dbHost,
    dbPort: target.port ?? input.connection.dbPort,
    dbUser: target.user ?? input.connection.dbUser,
    dbPassword: target.password ?? input.connection.dbPassword,
  };
}

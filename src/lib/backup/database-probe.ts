import {
  connectionFromConfig,
  type DatabaseConnection,
} from '@/lib/database';
import { db } from '@/lib/db';
import { backupConfigs, servers } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

/** HTTP-shaped error shared by the database probe routes. */
export class DatabaseProbeHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DatabaseProbeHttpError';
    this.status = status;
  }
}

type DatabaseProbeData = {
  sourceKind: 'local' | 'server';
  serverId?: string | null;
  dbEngine: string;
  dbClient: string;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbPort?: number | null;
  dbUser?: string;
  dbPassword?: string | null;
  sourcePath?: string;
};

/**
 * Resolve a probe connection the same way for `database/test` and
 * `database/list`, including the stored-password reuse rules of the edit form.
 */
export async function resolveDatabaseProbeConnection(
  body: unknown,
  data: DatabaseProbeData,
  options?: { database?: string }
): Promise<DatabaseConnection> {
  const record =
    body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const useStoredPassword = record.useStoredPassword === true;
  const backupId = typeof record.backupId === 'string' ? record.backupId : '';
  let dbPassword = data.dbPassword ?? '';
  if (useStoredPassword) {
    if (!backupId) {
      throw new DatabaseProbeHttpError(
        'backupId is required to use the stored password',
        400
      );
    }
    const stored = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, backupId),
    });
    if (!stored) {
      throw new DatabaseProbeHttpError('Backup not found', 404);
    }
    if (!stored.dbPassword) {
      throw new DatabaseProbeHttpError(
        'No stored database password — enter one to test',
        400
      );
    }
    // Only reuse the secret against the exact saved target. Otherwise any
    // caller allowed to run tests could point the stored password at a host
    // they control.
    // Default host, port and client compare equal to their omitted form.
    const norm = (v: unknown) =>
      v === null || v === undefined ? '' : String(v).trim();
    const engine = norm(data.dbEngine).toLowerCase();
    const defaultPort =
      engine === 'postgres'
        ? 5432
        : engine === 'mysql' || engine === 'mariadb'
          ? 3306
          : null;
    const normPort = (value: unknown) => {
      const text = norm(value);
      if (!text) return defaultPort;
      const parsed = Number(text);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : text;
    };
    const normHost = (value: unknown) => norm(value) || '127.0.0.1';
    const normClient = (value: unknown) => norm(value) || 'native';
    const targetUnchanged =
      norm(data.sourceKind) === norm(stored.sourceKind) &&
      (data.sourceKind !== 'server' ||
        norm(data.serverId) === norm(stored.serverId)) &&
      norm(data.dbEngine) === norm(stored.dbEngine) &&
      normClient(data.dbClient) === normClient(stored.dbClient) &&
      norm(data.dbContainer) === norm(stored.dbContainer) &&
      normHost(data.dbHost) === normHost(stored.dbHost) &&
      normPort(data.dbPort) === normPort(stored.dbPort) &&
      norm(data.dbUser) === norm(stored.dbUser);
    if (!targetUnchanged) {
      throw new DatabaseProbeHttpError(
        'Connection settings changed — enter the database password to test them',
        400
      );
    }
    dbPassword = stored.dbPassword;
  }

  return connectionFromConfig({
    dbEngine: data.dbEngine,
    dbClient: data.dbClient,
    dbContainer: data.dbContainer,
    dbHost: data.dbHost,
    dbPort: data.dbPort,
    dbUser: data.dbUser,
    dbPassword,
    sourcePath: options?.database ?? data.sourcePath ?? '',
  });
}

export async function loadDatabaseProbeServer(serverId: string | null | undefined) {
  const server = await db.query.servers.findFirst({
    where: eq(servers.id, serverId ?? ''),
  });
  if (!server) {
    throw new DatabaseProbeHttpError('Server not found', 404);
  }
  return server;
}

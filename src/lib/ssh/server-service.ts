import { db } from '@/lib/db';
import { backupConfigs, servers, sshKeys } from '@/lib/db/schema';
import { claimSshKey } from '@/lib/ssh/provisional-keys';
import {
  serverInputSchema,
  validateServerCredentials,
  validateSshKeyMaterial,
} from '@/lib/ssh/key-validate';
import { eq, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';

export class ServerNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `Server not found: ${id}` : 'Server not found');
    this.name = 'ServerNotFoundError';
  }
}

export class ServerFieldValidationError extends Error {
  readonly status = 400;
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'ServerFieldValidationError';
    this.field = field;
  }
}

export type ReferencingBackup = {
  id: string;
  name: string;
  roles: Array<'source' | 'destination'>;
};

export class ServerInUseError extends Error {
  readonly status = 409;
  readonly backups: ReferencingBackup[];

  constructor(backups: ReferencingBackup[]) {
    super(
      'Server is used by backup configurations. Delete or reassign those backups first.'
    );
    this.name = 'ServerInUseError';
    this.backups = backups;
  }
}

export function backupRolesForServer(
  backup: { serverId: string | null; destinationServerId: string | null },
  serverId: string
): Array<'source' | 'destination'> {
  const roles: Array<'source' | 'destination'> = [];
  if (backup.serverId === serverId) roles.push('source');
  if (backup.destinationServerId === serverId) roles.push('destination');
  return roles;
}

async function validateSelectedSshKey(sshKeyId: string | null) {
  if (!sshKeyId) return;
  const storedKey = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, sshKeyId),
  });
  if (!storedKey) {
    throw new ServerFieldValidationError('sshKeyId', 'Selected SSH key not found');
  }
  const storedKeyCheck = await validateSshKeyMaterial(storedKey);
  if (!storedKeyCheck.ok) {
    throw new ServerFieldValidationError(
      'sshKeyId',
      `Selected SSH key is unusable: ${storedKeyCheck.message}`
    );
  }
}

export async function listServers() {
  return db.query.servers.findMany({
    with: { sshKey: { columns: { id: true, name: true } } },
  });
}

export async function getServerRow(id: string) {
  const server = await db.query.servers.findFirst({
    where: eq(servers.id, id),
    with: { sshKey: { columns: { id: true, name: true } } },
  });
  if (!server) throw new ServerNotFoundError(id);
  return server;
}

export async function createServer(input: unknown) {
  const validatedData = serverInputSchema.parse(input);
  const sshKeyId = validatedData.sshKeyId?.trim() || null;

  if (validatedData.authType === 'key' && sshKeyId) {
    await validateSelectedSshKey(sshKeyId);
  }

  const credentialCheck = await validateServerCredentials({
    authType: validatedData.authType,
    password: validatedData.password,
    privateKey: validatedData.privateKey,
    sshKeyId,
    systemKeyPath: validatedData.systemKeyPath,
  });
  if (!credentialCheck.ok) {
    throw new ServerFieldValidationError(credentialCheck.field, credentialCheck.message);
  }

  const newServer = {
    id: nanoid(),
    name: validatedData.name,
    host: validatedData.host,
    port: validatedData.port,
    username: validatedData.username,
    authType: validatedData.authType,
    password:
      validatedData.authType === 'password' ? validatedData.password ?? null : null,
    privateKey:
      validatedData.authType === 'key' ? validatedData.privateKey?.trim() || null : null,
    sshKeyId: validatedData.authType === 'key' ? sshKeyId : null,
    systemKeyPath:
      validatedData.authType === 'key'
        ? validatedData.systemKeyPath?.trim() || null
        : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await db.insert(servers).values(newServer);
  await claimSshKey(newServer.sshKeyId);
  return newServer;
}

export async function updateServer(id: string, input: unknown) {
  const existingServer = await db.query.servers.findFirst({
    where: eq(servers.id, id),
  });
  if (!existingServer) throw new ServerNotFoundError(id);

  const isRecord = input && typeof input === 'object' && !Array.isArray(input);
  const definedBody: Record<string, unknown> = isRecord
    ? Object.fromEntries(
        Object.entries(input as Record<string, unknown>).filter(
          ([, value]) => value !== undefined
        )
      )
    : {};
  const parsedInput = isRecord
    ? {
        name: existingServer.name,
        host: existingServer.host,
        port: existingServer.port ?? 22,
        username: existingServer.username,
        authType: existingServer.authType,
        sshKeyId: existingServer.sshKeyId,
        systemKeyPath: existingServer.systemKeyPath,
        ...definedBody,
      }
    : input;

  const validatedData = serverInputSchema.parse(parsedInput);

  // Blank secrets on update mean "keep the stored value"; explicit null clears.
  const password =
    validatedData.password && validatedData.password.trim()
      ? validatedData.password
      : existingServer.password;
  const privateKey =
    validatedData.privateKey && validatedData.privateKey.trim()
      ? validatedData.privateKey
      : existingServer.privateKey;
  const sshKeyId =
    validatedData.sshKeyId !== undefined
      ? validatedData.sshKeyId?.trim() || null
      : existingServer.sshKeyId;
  const systemKeyPath =
    validatedData.systemKeyPath !== undefined
      ? validatedData.systemKeyPath?.trim() || null
      : existingServer.systemKeyPath;

  if (validatedData.authType === 'key' && sshKeyId) {
    await validateSelectedSshKey(sshKeyId);
  }

  const credentialCheck = await validateServerCredentials({
    authType: validatedData.authType,
    password,
    privateKey,
    sshKeyId,
    systemKeyPath,
  });
  if (!credentialCheck.ok) {
    throw new ServerFieldValidationError(credentialCheck.field, credentialCheck.message);
  }

  await db
    .update(servers)
    .set({
      name: validatedData.name,
      host: validatedData.host,
      port: validatedData.port,
      username: validatedData.username,
      authType: validatedData.authType,
      password: validatedData.authType === 'password' ? password ?? null : null,
      privateKey:
        validatedData.authType === 'key' ? privateKey?.trim() || null : null,
      sshKeyId: validatedData.authType === 'key' ? sshKeyId : null,
      systemKeyPath:
        validatedData.authType === 'key' ? systemKeyPath : null,
      updatedAt: new Date(),
    })
    .where(eq(servers.id, id));

  await claimSshKey(validatedData.authType === 'key' ? sshKeyId : null);

  const updatedServer = await db.query.servers.findFirst({
    where: eq(servers.id, id),
  });
  return updatedServer;
}

export async function deleteServer(id: string) {
  const existing = await db.query.servers.findFirst({ where: eq(servers.id, id) });
  if (!existing) throw new ServerNotFoundError(id);

  const referencingBackups = await db.query.backupConfigs.findMany({
    where: or(eq(backupConfigs.serverId, id), eq(backupConfigs.destinationServerId, id)),
    columns: {
      id: true,
      name: true,
      serverId: true,
      destinationServerId: true,
    },
  });
  if (referencingBackups.length > 0) {
    throw new ServerInUseError(
      referencingBackups.map((backup) => ({
        id: backup.id,
        name: backup.name,
        roles: backupRolesForServer(backup, id),
      }))
    );
  }

  await db.delete(servers).where(eq(servers.id, id));
  return existing;
}

export async function testStoredServer(id: string) {
  const server = await db.query.servers.findFirst({
    where: eq(servers.id, id),
  });
  if (!server) throw new ServerNotFoundError(id);
  const { testServerBackupCapabilities } = await import('@/lib/ssh');
  const result = await testServerBackupCapabilities(server);
  return { server, result };
}

import { redactSshKey } from '@/lib/api/redact';
import { db } from '@/lib/db';
import { gitRepos, servers, sshKeys } from '@/lib/db/schema';
import {
  buildAuthorizedKeysInstallCommand,
  derivePublicKeyFromPrivate,
  generateStoredEd25519KeyPair,
} from '@/lib/ssh/generate-key';
import {
  validatePrivateKeyMaterial,
  validatePrivateKeyPath,
  validateSshKeyMaterial,
} from '@/lib/ssh/key-validate';
import { findGitReposUsingSshKey, findServersUsingSshKey } from '@/lib/ssh/key-usage';
import {
  sshKeyCreateSchema,
  sshKeyGenerateSchema,
  sshKeyUpdateSchema,
} from '@/lib/ssh/ssh-key-schemas';
import { eq } from 'drizzle-orm';
import { promises as fs } from 'fs';
import { nanoid } from 'nanoid';
import os from 'os';
import path from 'path';

export interface SystemSSHKey {
  name: string;
  privateKeyPath: string;
  publicKeyPath?: string;
}

export class SshKeyNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `SSH key not found: ${id}` : 'SSH key not found');
    this.name = 'SshKeyNotFoundError';
  }
}

export class SshKeyFieldError extends Error {
  readonly status = 400;
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'SshKeyFieldError';
    this.field = field;
  }
}

export class SshKeyCommandError extends Error {
  readonly status = 400;
  readonly details?: Array<{ path: string[]; message: string }>;

  constructor(
    message: string,
    details?: Array<{ path: string[]; message: string }>
  ) {
    super(message);
    this.name = 'SshKeyCommandError';
    this.details = details;
  }
}

export class SshKeyInUseError extends Error {
  readonly status = 409;
  readonly servers: Array<{ id: string; name: string }>;
  readonly gitRepos: Array<{ id: string; name: string }>;

  constructor(
    usedByServers: Array<{ id: string; name: string }>,
    usedByGitRepos: Array<{ id: string; name: string }>
  ) {
    super('SSH key is used by servers or Git repositories. Reassign or delete those first.');
    this.name = 'SshKeyInUseError';
    this.servers = usedByServers;
    this.gitRepos = usedByGitRepos;
  }
}

async function findSystemSSHKeys(): Promise<SystemSSHKey[]> {
  const sshDir = path.join(os.homedir(), '.ssh');
  try {
    const files = await fs.readdir(sshDir);
    const keyPairs: SystemSSHKey[] = [];
    const privateKeys = files.filter(
      (file) =>
        !file.endsWith('.pub') &&
        !file.includes('known_hosts') &&
        !file.includes('config') &&
        !file.includes('authorized_keys')
    );
    for (const privateKey of privateKeys) {
      const privateKeyPath = path.join(sshDir, privateKey);
      const publicKeyPath = path.join(sshDir, `${privateKey}.pub`);
      const hasPublicKey = files.includes(`${privateKey}.pub`);
      keyPairs.push({
        name: privateKey,
        privateKeyPath,
        publicKeyPath: hasPublicKey ? publicKeyPath : undefined,
      });
    }
    return keyPairs;
  } catch (error) {
    console.error('Failed to read SSH directory:', error);
    return [];
  }
}

export async function listSshKeys(includeSystem = false) {
  const storedKeys = await db.select().from(sshKeys);
  const allServers = await db
    .select({ id: servers.id, name: servers.name, sshKeyId: servers.sshKeyId })
    .from(servers);
  const allGitRepos = await db
    .select({ id: gitRepos.id, name: gitRepos.name, sshKeyId: gitRepos.sshKeyId })
    .from(gitRepos);

  const storedKeysWithUsage = storedKeys.map((key) => {
    const usedByServers = findServersUsingSshKey(allServers, key.id);
    const usedByGitRepos = findGitReposUsingSshKey(allGitRepos, key.id);
    return {
      ...redactSshKey(key as unknown as Record<string, unknown>),
      provisional: Boolean(key.provisional),
      inUse: usedByServers.length > 0 || usedByGitRepos.length > 0,
      usedByServers,
      usedByGitRepos,
    };
  });

  const systemKeys = includeSystem ? await findSystemSSHKeys() : [];
  return { storedKeys: storedKeysWithUsage, systemKeys };
}

export async function getSshKeyView(id: string) {
  const key = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, id),
  });
  if (!key) throw new SshKeyNotFoundError(id);

  const allServers = await db.query.servers.findMany({
    columns: { id: true, name: true, sshKeyId: true },
  });
  const usedByServers = findServersUsingSshKey(allServers, id);
  const allGitRepos = await db.query.gitRepos.findMany({
    columns: { id: true, name: true, sshKeyId: true },
  });
  const usedByGitRepos = findGitReposUsingSshKey(allGitRepos, id);

  return {
    ...redactSshKey(key as unknown as Record<string, unknown>),
    usedByServers,
    usedByGitRepos,
  };
}

export async function createSshKey(input: unknown) {
  const validatedData = sshKeyCreateSchema.parse(input);

  const privateKeyContent = validatedData.privateKeyContent?.trim()
    ? validatedData.privateKeyContent
    : undefined;
  const privateKeyPath = validatedData.privateKeyPath?.trim() || undefined;

  if (privateKeyContent && privateKeyPath) {
    throw new SshKeyFieldError(
      'privateKeyContent',
      'Provide either private key content or a private key path, not both'
    );
  }
  if (!privateKeyContent && !privateKeyPath) {
    throw new SshKeyFieldError(
      'privateKeyContent',
      'Private key content is required and must be a valid key'
    );
  }

  if (privateKeyContent) {
    const result = await validatePrivateKeyMaterial(privateKeyContent);
    if (!result.ok) {
      throw new SshKeyFieldError('privateKeyContent', result.message);
    }
  } else if (privateKeyPath) {
    const result = await validatePrivateKeyPath(privateKeyPath);
    if (!result.ok) {
      throw new SshKeyFieldError('privateKeyPath', result.message);
    }
  }

  const newKey = {
    id: nanoid(),
    name: validatedData.name,
    ...(privateKeyContent ? { privateKeyContent } : {}),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(validatedData.publicKeyPath?.trim()
      ? { publicKeyPath: validatedData.publicKeyPath.trim() }
      : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(sshKeys).values(newKey);
  return newKey;
}

export async function updateSshKey(id: string, input: unknown) {
  const validatedData = sshKeyUpdateSchema.parse(input);

  const existingKey = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, id),
  });
  if (!existingKey) throw new SshKeyNotFoundError(id);

  // Blank content/path on update means "keep the stored material".
  const privateKeyContent = validatedData.privateKeyContent?.trim()
    ? validatedData.privateKeyContent
    : undefined;
  const privateKeyPath = validatedData.privateKeyPath?.trim() || undefined;

  if (privateKeyContent && privateKeyPath) {
    throw new SshKeyFieldError(
      'privateKeyContent',
      'Provide either private key content or a private key path, not both'
    );
  }

  let materialUpdate: {
    privateKeyContent?: string | null;
    privateKeyPath?: string | null;
  } = {};

  if (privateKeyContent) {
    const result = await validatePrivateKeyMaterial(privateKeyContent);
    if (!result.ok) {
      throw new SshKeyFieldError('privateKeyContent', result.message);
    }
    materialUpdate = { privateKeyContent, privateKeyPath: null };
  } else if (privateKeyPath) {
    const result = await validatePrivateKeyPath(privateKeyPath);
    if (!result.ok) {
      throw new SshKeyFieldError('privateKeyPath', result.message);
    }
    materialUpdate = { privateKeyPath, privateKeyContent: null };
  } else {
    const existingCheck = await validateSshKeyMaterial(existingKey);
    if (!existingCheck.ok) {
      throw new SshKeyFieldError(
        'privateKeyContent',
        `Private key content is required and must be a valid key (${existingCheck.message})`
      );
    }
  }

  await db
    .update(sshKeys)
    .set({
      ...(validatedData.name !== undefined ? { name: validatedData.name } : {}),
      ...(validatedData.publicKeyPath !== undefined
        ? { publicKeyPath: validatedData.publicKeyPath.trim() || null }
        : {}),
      ...materialUpdate,
      updatedAt: new Date(),
    })
    .where(eq(sshKeys.id, id));

  const updatedKey = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, id),
  });
  if (!updatedKey) throw new SshKeyNotFoundError(id);
  return updatedKey;
}

export async function getSshKeyInstallCommand(id: string) {
  const key = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, id),
  });
  if (!key) throw new SshKeyNotFoundError(id);

  let privateKey = key.privateKeyContent?.trim() || '';
  if (!privateKey && key.privateKeyPath) {
    try {
      privateKey = (await fs.readFile(key.privateKeyPath, 'utf8')).trim();
    } catch {
      throw new SshKeyCommandError('Failed to read private key file for this SSH key');
    }
  }
  if (!privateKey) {
    throw new SshKeyCommandError(
      'This key has no private key content — cannot build an install command'
    );
  }

  const keyCheck = await validatePrivateKeyMaterial(privateKey);
  if (!keyCheck.ok) {
    throw new SshKeyCommandError('Saved SSH key could not be parsed — re-add it', [
      { path: ['privateKeyContent'], message: keyCheck.message },
    ]);
  }

  const publicKey = await derivePublicKeyFromPrivate(privateKey);
  return {
    id: key.id,
    name: key.name,
    publicKey,
    installCommand: buildAuthorizedKeysInstallCommand(publicKey),
  };
}

export async function deleteSshKey(id: string) {
  const existing = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, id),
    columns: { id: true },
  });
  if (!existing) throw new SshKeyNotFoundError(id);

  const allServers = await db.query.servers.findMany({
    columns: { id: true, name: true, sshKeyId: true },
  });
  const usedByServers = findServersUsingSshKey(allServers, id);
  const allGitRepos = await db.query.gitRepos.findMany({
    columns: { id: true, name: true, sshKeyId: true },
  });
  const usedByGitRepos = findGitReposUsingSshKey(allGitRepos, id);

  if (usedByServers.length > 0 || usedByGitRepos.length > 0) {
    throw new SshKeyInUseError(usedByServers, usedByGitRepos);
  }

  await db.delete(sshKeys).where(eq(sshKeys.id, id));
  return existing;
}

export async function generateSshKey(input: unknown) {
  const body = input ?? {};
  const { name: requestedName, provisional } = sshKeyGenerateSchema.parse(body);
  const id = nanoid();
  const name =
    requestedName?.trim() || `LazyBackup ${new Date().toISOString().slice(0, 10)}`;

  const { privateKey, publicKey } = await generateStoredEd25519KeyPair(
    `lazybackup:${name}`
  );

  const newKey = {
    id,
    name,
    privateKeyContent: privateKey,
    provisional: provisional === true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(sshKeys).values(newKey);

  return {
    id: newKey.id,
    name: newKey.name,
    publicKey,
    installCommand: buildAuthorizedKeysInstallCommand(publicKey),
    provisional: newKey.provisional,
    createdAt: newKey.createdAt,
    updatedAt: newKey.updatedAt,
  };
}

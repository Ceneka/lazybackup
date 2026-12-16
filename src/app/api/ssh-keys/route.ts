import { redactSshKey } from '@/lib/api/redact';
import { db } from '@/lib/db';
import { gitRepos, servers, sshKeys } from '@/lib/db/schema';
import { findGitReposUsingSshKey, findServersUsingSshKey } from '@/lib/ssh/key-usage';
import {
  validatePrivateKeyMaterial,
  validatePrivateKeyPath,
} from '@/lib/ssh/key-validate';
import { promises as fs } from 'fs';
import { nanoid } from 'nanoid';
import { NextRequest, NextResponse } from 'next/server';
import os from 'os';
import path from 'path';
import { z } from 'zod';

// Type definitions
interface SystemSSHKey {
  name: string;
  privateKeyPath: string;
  publicKeyPath?: string;
}

// SSH key validation schema
const sshKeySchema = z.object({
  name: z.string().min(1, 'Name is required'),
  privateKeyPath: z.string().optional(),
  publicKeyPath: z.string().optional(),
  privateKeyContent: z.string().optional(),
});

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

// Helper function to search for SSH keys in .ssh directory
async function findSystemSSHKeys(): Promise<SystemSSHKey[]> {
  const sshDir = path.join(os.homedir(), '.ssh');
  try {
    const files = await fs.readdir(sshDir);

    const keyPairs: SystemSSHKey[] = [];
    const privateKeys = files.filter(file =>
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
        publicKeyPath: hasPublicKey ? publicKeyPath : undefined
      });
    }

    return keyPairs;
  } catch (error) {
    console.error('Failed to read SSH directory:', error);
    return [];
  }
}

// GET /api/ssh-keys - List all SSH keys
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const includeSystem = searchParams.get('includeSystem') === 'true';

  try {
    // Get stored SSH keys from database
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

    // If system keys are requested, find and include them
    let systemKeys: SystemSSHKey[] = [];
    if (includeSystem) {
      systemKeys = await findSystemSSHKeys();
    }

    return NextResponse.json({
      storedKeys: storedKeysWithUsage,
      systemKeys
    });
  } catch (error) {
    console.error('Failed to fetch SSH keys:', error);
    return NextResponse.json(
      { error: 'Failed to fetch SSH keys' },
      { status: 500 }
    );
  }
}

// POST /api/ssh-keys - Create a new SSH key
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    // Validate the request body
    const validatedData = sshKeySchema.parse(body);

    const privateKeyContent = validatedData.privateKeyContent?.trim()
      ? validatedData.privateKeyContent
      : undefined;
    const privateKeyPath = validatedData.privateKeyPath?.trim() || undefined;

    if (privateKeyContent && privateKeyPath) {
      return fieldError(
        'privateKeyContent',
        'Provide either private key content or a private key path, not both'
      );
    }

    if (!privateKeyContent && !privateKeyPath) {
      return fieldError(
        'privateKeyContent',
        'Private key content is required and must be a valid key'
      );
    }

    // Validate the material the OpenSSH client will use so a bad key is not stored.
    if (privateKeyContent) {
      const result = await validatePrivateKeyMaterial(privateKeyContent);
      if (!result.ok) {
        return fieldError('privateKeyContent', result.message);
      }
    } else if (privateKeyPath) {
      const result = await validatePrivateKeyPath(privateKeyPath);
      if (!result.ok) {
        return fieldError('privateKeyPath', result.message);
      }
    }

    // Create a new SSH key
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

    // Insert the SSH key into the database
    await db.insert(sshKeys).values(newKey);

    return NextResponse.json(
      redactSshKey(newKey as unknown as Record<string, unknown>),
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create SSH key:', error);

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to create SSH key' },
      { status: 500 }
    );
  }
} 

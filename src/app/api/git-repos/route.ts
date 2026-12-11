import { redactGitRepo } from '@/lib/api/redact';
import { db } from '@/lib/db';
import { gitRepos, sshKeys } from '@/lib/db/schema';
import { gitRepoSchema } from '@/lib/git/schema';
import { validateSshKeyMaterial } from '@/lib/ssh/key-validate';
import { claimSshKey } from '@/lib/ssh/provisional-keys';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

/** A selected stored key must exist and hold material OpenSSH can actually load. */
async function validateSelectedSshKey(sshKeyId: string | null) {
  if (!sshKeyId) return null;

  const storedKey = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, sshKeyId),
  });
  if (!storedKey) {
    return fieldError('sshKeyId', 'Selected SSH key not found');
  }

  const storedKeyCheck = await validateSshKeyMaterial(storedKey);
  if (!storedKeyCheck.ok) {
    return fieldError(
      'sshKeyId',
      `Selected SSH key is unusable: ${storedKeyCheck.message}`
    );
  }
  return null;
}

// GET /api/git-repos
export async function GET() {
  try {
    const repos = await db.query.gitRepos.findMany({
      with: { sshKey: { columns: { id: true, name: true } } },
    });
    return NextResponse.json(repos.map((row) => redactGitRepo(row as unknown as Record<string, unknown>)));
  } catch (error) {
    console.error('Failed to fetch Git repos:', error);
    return NextResponse.json({ error: 'Failed to fetch Git repositories' }, { status: 500 });
  }
}

// POST /api/git-repos
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const validatedData = gitRepoSchema.parse(body);

    const keyError = await validateSelectedSshKey(validatedData.sshKeyId);
    if (keyError) return keyError;

    const newRepo = {
      id: nanoid(),
      ...validatedData,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await db.insert(gitRepos).values(newRepo);
    // A key picked in the form is now really used; stop the provisional sweep.
    await claimSshKey(validatedData.sshKeyId);
    return NextResponse.json(
      redactGitRepo(newRepo as unknown as Record<string, unknown>),
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create Git repo:', error);
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: 'Failed to create Git repository' }, { status: 500 });
  }
}

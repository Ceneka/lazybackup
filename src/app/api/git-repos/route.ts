import { redactGitRepo } from '@/lib/api/redact';
import {
  createGitRepo,
  GitRepoFieldError,
  listGitRepos,
} from '@/lib/git/repo-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

// GET /api/git-repos
export async function GET() {
  try {
    const repos = await listGitRepos();
    return NextResponse.json(
      repos.map((row) => redactGitRepo(row as unknown as Record<string, unknown>))
    );
  } catch (error) {
    console.error('Failed to fetch Git repos:', error);
    return NextResponse.json({ error: 'Failed to fetch Git repositories' }, { status: 500 });
  }
}

// POST /api/git-repos
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const newRepo = await createGitRepo(body);
    return NextResponse.json(
      redactGitRepo(newRepo as unknown as Record<string, unknown>),
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create Git repo:', error);
    if (error instanceof GitRepoFieldError) {
      return fieldError(error.field, error.message);
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: 'Failed to create Git repository' }, { status: 500 });
  }
}

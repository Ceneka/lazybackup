import { redactGitRepo } from '@/lib/api/redact';
import {
  deleteGitRepo,
  getGitRepoDetail,
  GitRepoFieldError,
  GitRepoInUseError,
  GitRepoNotFoundError,
  updateGitRepo,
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

// GET /api/git-repos/:id
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { repo, usedByBackups } = await getGitRepoDetail(id);
    return NextResponse.json({
      ...redactGitRepo(repo as unknown as Record<string, unknown>),
      usedByBackups,
    });
  } catch (error) {
    console.error('Failed to fetch Git repo:', error);
    if (error instanceof GitRepoNotFoundError) {
      return NextResponse.json({ error: 'Git repository not found' }, { status: 404 });
    }
    return NextResponse.json({ error: 'Failed to fetch Git repository' }, { status: 500 });
  }
}

// PUT /api/git-repos/:id
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const updated = await updateGitRepo(id, body);
    return NextResponse.json(
      updated ? redactGitRepo(updated as unknown as Record<string, unknown>) : updated
    );
  } catch (error) {
    console.error('Failed to update Git repo:', error);
    if (error instanceof GitRepoNotFoundError) {
      return NextResponse.json({ error: 'Git repository not found' }, { status: 404 });
    }
    if (error instanceof GitRepoFieldError) {
      return fieldError(error.field, error.message);
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: 'Failed to update Git repository' }, { status: 500 });
  }
}

// DELETE /api/git-repos/:id
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await deleteGitRepo(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete Git repo:', error);
    if (error instanceof GitRepoNotFoundError) {
      return NextResponse.json({ error: 'Git repository not found' }, { status: 404 });
    }
    if (error instanceof GitRepoInUseError) {
      return NextResponse.json(
        {
          error: 'Git repository is used by backups',
          backups: error.backups.map((backup) => ({
            id: backup.id,
            name: backup.name,
            roles: ['source'],
          })),
        },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: 'Failed to delete Git repository' }, { status: 500 });
  }
}

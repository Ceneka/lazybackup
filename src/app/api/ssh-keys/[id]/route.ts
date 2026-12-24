import { redactSshKey } from '@/lib/api/redact';
import {
  deleteSshKey,
  getSshKeyView,
  SshKeyFieldError,
  SshKeyInUseError,
  SshKeyNotFoundError,
  updateSshKey,
} from '@/lib/ssh/key-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

// GET /api/ssh-keys/:id - Get SSH key by ID
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    return NextResponse.json(await getSshKeyView(id));
  } catch (error) {
    console.error('Failed to fetch SSH key:', error);
    if (error instanceof SshKeyNotFoundError) {
      return NextResponse.json({ error: 'SSH key not found' }, { status: 404 });
    }
    return NextResponse.json(
      { error: 'Failed to fetch SSH key' },
      { status: 500 }
    );
  }
}

// PUT /api/ssh-keys/:id - Update SSH key
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const updatedKey = await updateSshKey(id, body);
    return NextResponse.json(
      redactSshKey(updatedKey as unknown as Record<string, unknown>)
    );
  } catch (error) {
    console.error('Failed to update SSH key:', error);

    if (error instanceof SshKeyNotFoundError) {
      return NextResponse.json({ error: 'SSH key not found' }, { status: 404 });
    }

    if (error instanceof SshKeyFieldError) {
      return fieldError(error.field, error.message);
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to update SSH key' },
      { status: 500 }
    );
  }
}

// DELETE /api/ssh-keys/:id - Delete SSH key
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await deleteSshKey(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete SSH key:', error);
    if (error instanceof SshKeyNotFoundError) {
      return NextResponse.json({ error: 'SSH key not found' }, { status: 404 });
    }
    if (error instanceof SshKeyInUseError) {
      return NextResponse.json(
        {
          error:
            'SSH key is used by servers or Git repositories. Reassign or delete those first.',
          servers: error.servers,
          gitRepos: error.gitRepos,
        },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to delete SSH key' },
      { status: 500 }
    );
  }
}

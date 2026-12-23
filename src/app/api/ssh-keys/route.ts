import { redactSshKey } from '@/lib/api/redact';
import {
  createSshKey,
  listSshKeys,
  SshKeyFieldError,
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

// GET /api/ssh-keys - List all SSH keys
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const includeSystem = searchParams.get('includeSystem') === 'true';

  try {
    return NextResponse.json(await listSshKeys(includeSystem));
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
    const newKey = await createSshKey(body);
    return NextResponse.json(
      newKey ? redactSshKey(newKey as unknown as Record<string, unknown>) : newKey,
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create SSH key:', error);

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
      { error: 'Failed to create SSH key' },
      { status: 500 }
    );
  }
}

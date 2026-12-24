import { redactServer } from '@/lib/api/redact';
import { db } from '@/lib/db';
import { createServer, ServerFieldValidationError } from '@/lib/ssh/server-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

// GET /api/servers - List all servers
export async function GET() {
  try {
    const allServers = await db.query.servers.findMany({
      with: { sshKey: { columns: { id: true, name: true } } },
    });
    return NextResponse.json(
      allServers.map((s) => redactServer(s as unknown as Record<string, unknown>))
    );
  } catch (error) {
    console.error('Failed to fetch servers:', error);
    return NextResponse.json(
      { error: 'Failed to fetch servers' },
      { status: 500 }
    );
  }
}

// POST /api/servers - Create a new server
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const newServer = await createServer(body);
    return NextResponse.json(
      redactServer(newServer as unknown as Record<string, unknown>),
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create server:', error);

    if (error instanceof ServerFieldValidationError) {
      return fieldError(error.field, error.message);
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to create server' },
      { status: 500 }
    );
  }
}

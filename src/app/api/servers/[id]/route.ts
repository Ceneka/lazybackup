import { redactServer } from '@/lib/api/redact';
import { db } from '@/lib/db';
import { backupConfigs, servers } from '@/lib/db/schema';
import {
  ServerFieldValidationError,
  ServerInUseError,
  ServerNotFoundError,
  backupRolesForServer,
  deleteServer,
  updateServer,
} from '@/lib/ssh/server-service';
import { eq, or } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(field: string, message: string) {
  return NextResponse.json(
    { error: message, details: [{ path: [field], message }] },
    { status: 400 }
  );
}

// GET /api/servers/:id - Get a single server
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // Get the server
    const server = await db.query.servers.findFirst({
      where: eq(servers.id, id),
      with: { sshKey: { columns: { id: true, name: true } } },
    });

    if (!server) {
      return NextResponse.json(
        { error: 'Server not found' },
        { status: 404 }
      );
    }

    const referencingBackups = await db.query.backupConfigs.findMany({
      where: or(
        eq(backupConfigs.serverId, id),
        eq(backupConfigs.destinationServerId, id)
      ),
      columns: {
        id: true,
        name: true,
        serverId: true,
        destinationServerId: true,
      },
    });

    return NextResponse.json({
      ...redactServer(server as unknown as Record<string, unknown>),
      usedByBackups: referencingBackups.map((backup) => ({
        id: backup.id,
        name: backup.name,
        roles: backupRolesForServer(backup, id),
      })),
    });
  } catch (error) {
    console.error('Failed to fetch server:', error);
    return NextResponse.json(
      { error: 'Failed to fetch server' },
      { status: 500 }
    );
  }
}

// PUT /api/servers/:id - Update a server
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const updatedServer = await updateServer(id, body);

    return NextResponse.json(
      updatedServer
        ? redactServer(updatedServer as unknown as Record<string, unknown>)
        : updatedServer
    );
  } catch (error) {
    console.error('Failed to update server:', error);

    if (error instanceof ServerNotFoundError) {
      return NextResponse.json({ error: 'Server not found' }, { status: 404 });
    }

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
      { error: 'Failed to update server' },
      { status: 500 }
    );
  }
}

// DELETE /api/servers/:id - Delete a server
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await deleteServer(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete server:', error);

    if (error instanceof ServerNotFoundError) {
      return NextResponse.json({ error: 'Server not found' }, { status: 404 });
    }

    if (error instanceof ServerInUseError) {
      return NextResponse.json(
        {
          error:
            'Server is used by backup configurations. Delete or reassign those backups first.',
          backups: error.backups,
        },
        { status: 409 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to delete server' },
      { status: 500 }
    );
  }
}

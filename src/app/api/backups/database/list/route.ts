import {
  DatabaseProbeHttpError,
  loadDatabaseProbeServer,
  resolveDatabaseProbeConnection,
} from '@/lib/backup/database-probe';
import { databaseListProbeSchema } from '@/lib/backup/database-probe-schema';
import { listDatabasesLocal, listDatabasesRemote } from '@/lib/database';
import { connectToServer } from '@/lib/ssh';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// POST /api/backups/database/list — list databases without saving
export async function POST(request: NextRequest) {
  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const data = databaseListProbeSchema.parse(body);
    const conn = await resolveDatabaseProbeConnection(body, data, {
      database: data.dbEngine === 'postgres' ? 'postgres' : '',
    });

    if (data.sourceKind === 'local') {
      const databases = await listDatabasesLocal(conn);
      return NextResponse.json({ databases });
    }

    const server = await loadDatabaseProbeServer(data.serverId);
    const ssh = await connectToServer({
      ...server,
      password: server.password || null,
      privateKey: server.privateKey || null,
      sshKeyId: server.sshKeyId || null,
      systemKeyPath: server.systemKeyPath || null,
    });

    try {
      const databases = await listDatabasesRemote(ssh, conn);
      return NextResponse.json({ databases });
    } finally {
      ssh.dispose();
    }
  } catch (error) {
    console.error('Database list probe failed:', error);

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    if (error instanceof DatabaseProbeHttpError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }

    const message =
      error instanceof Error ? error.message : 'Could not list databases';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

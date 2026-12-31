import {
  DatabaseProbeHttpError,
  loadDatabaseProbeServer,
  resolveDatabaseProbeConnection,
} from '@/lib/backup/database-probe';
import { databaseConnectionTestSchema } from '@/lib/backup/schema';
import {
  testDatabaseConnectionLocal,
  testDatabaseConnectionRemote,
} from '@/lib/database';
import { connectToServer } from '@/lib/ssh';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// POST /api/backups/database/test — probe SELECT 1 without persisting
export async function POST(request: NextRequest) {
  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const data = databaseConnectionTestSchema.parse(body);
    const conn = await resolveDatabaseProbeConnection(body, data);

    const testOptions = { connectionOnly: data.connectionOnly === true };
    if (data.sourceKind === 'local') {
      const result = await testDatabaseConnectionLocal(conn, testOptions);
      return NextResponse.json({ success: true, result: result.stdout });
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
      const result = await testDatabaseConnectionRemote(ssh, conn, testOptions);
      return NextResponse.json({ success: true, result: result.stdout });
    } finally {
      ssh.dispose();
    }
  } catch (error) {
    console.error('Database connection test failed:', error);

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
      error instanceof Error ? error.message : 'Database connection test failed';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

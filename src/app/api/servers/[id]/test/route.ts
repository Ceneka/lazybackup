import { db } from '@/lib/db';
import { servers } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

// GET|POST /api/servers/:id/test - SSH connection and backup tool availability (rsync/scp)
// POST is the same stored-endpoint probe (read_only tokens may call it; no
// caller-supplied target, so it cannot be used for SSRF/port scanning).
async function testServerById(id: string) {
  const server = await db.query.servers.findFirst({
    where: eq(servers.id, id),
  });

  if (!server) {
    return NextResponse.json(
      { error: 'Server not found' },
      { status: 404 }
    );
  }

  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    return NextResponse.json(
      { error: 'Not in Node.js environment' },
      { status: 500 }
    );
  }

  const { testServerBackupCapabilities } = await import('@/lib/ssh');

  const result = await testServerBackupCapabilities(server);

  return NextResponse.json({ ...result, authType: server.authType });
}

async function handleTest(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    return await testServerById(id);
  } catch (error) {
    console.error('Failed to test server:', error);
    return NextResponse.json(
      {
        error: 'Failed to test server',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTest(request, context);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTest(request, context);
} 

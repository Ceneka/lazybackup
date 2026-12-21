import { verifyBackupDedup } from '@/lib/backup/dedup-verify';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

function parseBooleanParam(value: string): boolean | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return null;
}

/**
 * GET /api/backups/:id/verify?readData=1
 *
 * Read-only integrity check of a backup's deduplicated chunk store. Without
 * `readData` it verifies manifests, indexes and chunk resolution; with
 * `readData=1` it also reads every pack once and verifies its sha256 and every
 * chunk blob. Allowed for read_only API tokens.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Deduplicated storage verification is only available in the Node.js runtime' },
        { status: 503 }
      );
    }

    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: {
        destinationServer: true,
        destinationS3Profile: true,
        destinationPeer: true,
      },
    });
    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const rawReadData = request.nextUrl.searchParams.get('readData');
    let readData = false;
    if (rawReadData !== null) {
      const parsed = parseBooleanParam(rawReadData);
      if (parsed === null) {
        return NextResponse.json(
          { error: 'Invalid readData parameter: expected true or false' },
          { status: 400 }
        );
      }
      readData = parsed;
    }

    const result = await verifyBackupDedup(config, { readData, signal: request.signal });
    return NextResponse.json(result);
  } catch (error) {
    console.error('Failed to verify backup deduplicated storage:', error);
    return NextResponse.json(
      {
        error: 'Failed to verify deduplicated storage',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

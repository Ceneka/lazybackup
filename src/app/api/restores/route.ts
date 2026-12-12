import { parseRestoreTargetSummary } from '@/lib/backup/restore-target-summary';
import { isAuthorized } from '@/lib/auth';
import { db } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function parseLimit(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

/**
 * GET /api/restores — restore attempts, newest first.
 *
 * Filters: `configId`, `historyId` (restores of one run), `limit`.
 * The list omits `logOutput`; GET /api/restores/[id] serves it.
 */
export async function GET(request: NextRequest) {
  const authorized = await isAuthorized(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const configId = searchParams.get('configId')?.trim() || null;
    const historyId = searchParams.get('historyId')?.trim() || null;
    const limit = parseLimit(searchParams.get('limit'));

    const conditions = [];
    if (configId) conditions.push(eq(restoreRuns.configId, configId));
    if (historyId) conditions.push(eq(restoreRuns.historyId, historyId));

    const rows = await db.query.restoreRuns.findMany({
      where: conditions.length > 0 ? and(...conditions) : undefined,
      orderBy: [desc(restoreRuns.startTime), desc(restoreRuns.id)],
      limit,
      columns: {
        id: true,
        historyId: true,
        configId: true,
        sourceType: true,
        targetSummary: true,
        startTime: true,
        endTime: true,
        status: true,
        errorMessage: true,
        triggeredBy: true,
      },
    });

    return NextResponse.json({
      restores: rows.map(({ targetSummary, ...row }) => ({
        ...row,
        target: parseRestoreTargetSummary(targetSummary),
      })),
      limit,
    });
  } catch (error) {
    console.error('Error fetching restore runs:', error);
    return NextResponse.json(
      { error: 'Failed to fetch restore runs' },
      { status: 500 }
    );
  }
}

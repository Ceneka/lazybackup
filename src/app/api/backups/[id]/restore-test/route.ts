import { READ_ONLY_DENIED, resolvePermissionAuth } from '@/lib/auth';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import {
  VerifyJobError,
  getBackupRestoreTestSummary,
  loadVerifyConfig,
  startRestoreTestJob,
  verifyTriggeredBy,
} from '@/lib/backup/verify-runs';
import { eq } from 'drizzle-orm';
import { isAuthorized } from '@/lib/auth';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const revalidate = 0;

const restoreTestBodySchema = z.object({
  historyId: z.string().min(1).nullable().optional(),
  wait: z.boolean().optional(),
});

function notNodeRuntimeResponse(): NextResponse | null {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
    return NextResponse.json(
      { error: 'Restore tests are only available in the Node.js runtime' },
      { status: 503 }
    );
  }
  return null;
}

function errorStatus(error: unknown): number | null {
  if (error instanceof VerifyJobError) return error.status;
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; statusCode?: unknown };
    if (typeof record.status === 'number') return record.status;
    if (typeof record.statusCode === 'number') return record.statusCode;
  }
  return null;
}

/**
 * GET /api/backups/:id/restore-test
 *
 * Latest restore-test runs (newest 20), the running one (if any) and the last
 * successful/finished timestamps. Allowed for read_only API tokens.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    if (!(await isAuthorized(request.headers.get('cookie'), request.headers.get('authorization')))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const runtimeError = notNodeRuntimeResponse();
    if (runtimeError) return runtimeError;
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      columns: { id: true },
    });
    if (!config) {
      return NextResponse.json({ error: 'Backup configuration not found' }, { status: 404 });
    }
    const summary = await getBackupRestoreTestSummary(id);
    return NextResponse.json(summary);
  } catch (error) {
    console.error('Failed to load restore test runs:', error);
    return NextResponse.json(
      {
        error: 'Failed to load restore test runs',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/backups/:id/restore-test
 *
 * Body `{ historyId?: string, wait?: boolean }`. Restores the latest successful
 * run (or the given historyId) into a disposable target and checks it loads.
 * Returns 202 `{ verifyId, status: 'running' }`; with `wait: true` waits and
 * returns the finished row. Not allowed for read_only tokens.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const runtimeError = notNodeRuntimeResponse();
    if (runtimeError) return runtimeError;
    const auth = await resolvePermissionAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (auth.apiToken?.permissions.includes('read_only')) {
      return NextResponse.json({ error: READ_ONLY_DENIED }, { status: 403 });
    }
    const rawBody = await request.json().catch(() => ({}));
    const parsed = restoreTestBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation error', details: parsed.error.issues },
        { status: 400 }
      );
    }
    const wait = parsed.data.wait === true;
    const config = await loadVerifyConfig(id);
    if (!config) {
      return NextResponse.json({ error: 'Backup configuration not found' }, { status: 404 });
    }
    const job = await startRestoreTestJob({
      config,
      historyId: parsed.data.historyId ?? null,
      triggeredBy: verifyTriggeredBy(auth),
    });
    if (wait) {
      const row = await job.done;
      return NextResponse.json(row);
    }
    return NextResponse.json({ verifyId: job.id, status: 'running' }, { status: 202 });
  } catch (error) {
    const status = errorStatus(error);
    if (status !== null) {
      return NextResponse.json(
        {
          error: error instanceof Error ? error.message : 'Restore test could not start',
          ...(error && typeof error === 'object' && 'verifyId' in error
            ? { verifyId: (error as { verifyId?: unknown }).verifyId }
            : {}),
        },
        { status }
      );
    }
    console.error('Failed to start restore test:', error);
    return NextResponse.json(
      {
        error: 'Failed to start restore test',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

import { resolvePermissionAuth } from '@/lib/auth';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import {
  VerifyJobError,
  getBackupVerifySummary,
  loadVerifyConfig,
  startVerifyJob,
  verifyTriggeredBy,
} from '@/lib/backup/verify-runs';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const revalidate = 0;

const verifyBodySchema = z.object({
  readData: z.boolean().optional(),
  wait: z.boolean().optional(),
});

function notNodeRuntimeResponse(): NextResponse | null {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
    return NextResponse.json(
      { error: 'Deduplicated storage verification is only available in the Node.js runtime' },
      { status: 503 }
    );
  }
  return null;
}

/**
 * GET /api/backups/:id/verify
 *
 * Latest verification runs (newest 20, without logs or heavy damage lists),
 * the currently running check (if any) and the last successful quick/deep
 * timestamps. Allowed for read_only API tokens.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const runtimeError = notNodeRuntimeResponse();
    if (runtimeError) return runtimeError;

    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      columns: { id: true },
    });
    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const summary = await getBackupVerifySummary(id);
    return NextResponse.json(summary);
  } catch (error) {
    console.error('Failed to load verification runs:', error);
    return NextResponse.json(
      {
        error: 'Failed to load verification runs',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/backups/:id/verify — start a quick or deep verification job.
 *
 * Body `{ readData?: boolean, wait?: boolean }`. Returns 202
 * `{ verifyId, status: 'running' }`; with `wait: true` it waits and returns the
 * finished row. Quick checks are allowed for read_only tokens; deep checks read
 * every pack and are refused (403) for read_only tokens.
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

    const rawBody = await request.json().catch(() => ({}));
    const parsed = verifyBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation error', details: parsed.error.issues },
        { status: 400 }
      );
    }
    const readData = parsed.data.readData === true;
    const wait = parsed.data.wait === true;

    const readOnly = Boolean(auth.apiToken?.permissions.includes('read_only'));
    if (readOnly && readData) {
      return NextResponse.json(
        {
          error:
            'Deep verification is not available to read_only API tokens: it reads every pack and can cost egress. Use a token without read_only or a browser session.',
        },
        { status: 403 }
      );
    }

    const config = await loadVerifyConfig(id);
    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const job = await startVerifyJob({
      config,
      readData,
      triggeredBy: verifyTriggeredBy(auth),
      manual: true,
    });

    if (wait) {
      const row = await job.done;
      return NextResponse.json(row);
    }
    return NextResponse.json(
      { verifyId: job.id, status: 'running' },
      { status: 202 }
    );
  } catch (error) {
    if (error instanceof VerifyJobError) {
      return NextResponse.json(
        {
          error: error.message,
          ...('verifyId' in error ? { verifyId: error.verifyId } : {}),
        },
        { status: error.status }
      );
    }
    console.error('Failed to start verification:', error);
    return NextResponse.json(
      {
        error: 'Failed to start verification',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

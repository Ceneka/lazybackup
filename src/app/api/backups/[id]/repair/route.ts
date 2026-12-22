import { READ_ONLY_DENIED, resolvePermissionAuth, writeAuditLog } from '@/lib/auth';
import {
  VerifyJobError,
  loadVerifyConfig,
  startRepairJob,
  verifyTriggeredBy,
} from '@/lib/backup/verify-runs';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const revalidate = 0;

const repairBodySchema = z.object({
  confirm: z.literal(true),
});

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
 * POST /api/backups/:id/repair — repair the latest known store damage.
 *
 * Body `{ confirm: true }`. Requires a finished verification that found
 * repairable damage (damaged packs or indexes). Returns 202 `{ verifyId }`;
 * poll `GET /api/verifications/:id`. Not allowed for read_only tokens.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Deduplicated storage repair is only available in the Node.js runtime' },
        { status: 503 }
      );
    }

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
    const parsed = repairBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Refusing to repair: pass confirm=true to proceed' },
        { status: 400 }
      );
    }

    const config = await loadVerifyConfig(id);
    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const actor = auth.apiToken
      ? { tokenId: auth.apiToken.id, tokenName: auth.apiToken.name }
      : auth.via === 'session'
        ? { tokenName: 'session' }
        : undefined;
    try {
      const job = await startRepairJob({
        config,
        triggeredBy: verifyTriggeredBy(auth),
      });
      await writeAuditLog(actor, 'repair_backup', {
        detail: `${config.id}: ${job.id}`,
        ok: true,
      });
      return NextResponse.json({ verifyId: job.id }, { status: 202 });
    } catch (error) {
      await writeAuditLog(actor, 'repair_backup', {
        detail: `${config.id}: ${error instanceof Error ? error.message : 'error'}`,
        ok: false,
      });
      throw error;
    }
  } catch (error) {
    const status = errorStatus(error);
    if (status !== null) {
      return NextResponse.json(
        {
          error: error instanceof Error ? error.message : 'Repair could not start',
        },
        { status }
      );
    }
    console.error('Failed to start storage repair:', error);
    return NextResponse.json(
      {
        error: 'Failed to start storage repair',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}

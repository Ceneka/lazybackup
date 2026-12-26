import { resolvePermissionAuth, writeAuditLog } from '@/lib/auth';
import { AutomationNotReadyError, resumeAutomation } from '@/lib/recovery/pause';
import { NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/scheduler/resume — start schedules, retries, verification and
 * retention on an instance that was recovered from a backup. Body
 * `{ confirm: true }`: the caller states that the original instance is off.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { confirm?: unknown } | null;
  if (body?.confirm !== true) {
    return NextResponse.json(
      {
        error:
          'Pass confirm=true after making sure the original instance is off: two instances writing to the same destinations delete each other’s backups',
      },
      { status: 400 }
    );
  }
  const auth = await resolvePermissionAuth(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
  const actor = auth.apiToken
    ? { tokenId: auth.apiToken.id, tokenName: auth.apiToken.name }
    : auth.via === 'session'
      ? { tokenName: 'session' }
      : undefined;
  try {
    const resumed = await resumeAutomation();
    await writeAuditLog(actor, 'resume_schedules', { ok: true });
    return NextResponse.json({ resumed, paused: false });
  } catch (error) {
    console.error('Failed to resume schedules:', error);
    await writeAuditLog(actor, 'resume_schedules', { ok: false });
    if (error instanceof AutomationNotReadyError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: 'Failed to resume schedules. Restart LazyBackup and check its log.' },
      { status: 500 }
    );
  }
}
